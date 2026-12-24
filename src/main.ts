import {
	App,
	debounce,
	Editor,
	EventRef,
	MarkdownView,
	Menu,
	MenuItem,
	Notice,
	Plugin,
	setIcon,
	SuggestModal,
	TFile,
} from 'obsidian';
import {
	AnnotationManagerSettings,
	AnnotationManagerSettingTab,
	EffectiveColors,
	effectivePartColors,
	isValidFontSize,
	migrateSettings,
	resolvedStyle,
} from './settings';
import { isDarkTheme } from './util';
import {
	parseAnnotations,
	Annotation,
	parseComments,
	resolveCommentTags,
	ParsedComment,
	COMMENT_PATTERN,
} from './parser';
import { renameTags, tagsIn } from './renameTags';
import { EditorView } from '@codemirror/view';
import { createAnnotationViewPlugin, createCommentDecorationViewPlugin } from './decoration';
import { AnnotationSidebarView, SIDEBAR_VIEW_TYPE } from './sidebar';
import { CommentSidebarView, COMMENT_SIDEBAR_VIEW_TYPE } from './commentSidebar';

// ── Typed views over Obsidian's undocumented internal APIs ────────────────
// These cast targets replace `any` so the rest of the code stays type-checked.

interface MenuItemWithSubmenu extends MenuItem {
	setSubmenu(): Menu;
}

interface RibbonContainer {
	containerEl?: HTMLElement;
}

interface WorkspaceInternals {
	rightRibbon?: RibbonContainer;
	rightSplit?: RibbonContainer;
}

interface DataviewPage {
	fields: Map<string, unknown>;
}

interface DataviewApi {
	index?: { pages?: Map<string, DataviewPage> };
}

interface DataviewPlugin {
	api?: DataviewApi;
}

interface AppInternals {
	plugins?: { plugins?: Record<string, DataviewPlugin | undefined> };
}

interface MetadataCacheInternals {
	on(name: 'dataview:metadata-change', callback: (type: string, file: TFile) => void): EventRef;
}

export default class AnnotationManagerPlugin extends Plugin {
	settings!: AnnotationManagerSettings;
	styleVersion = 0;
	// Annotation display toggles
	syntaxHidingEnabled = true; // hides {={id} and =} delimiters in LP / Reading View
	identifierFormattingEnabled = true; // applies custom color to the bracket+identifier portion
	textFormattingEnabled = true; // applies custom color to the annotation text content

	// Comment display toggles
	commentBracketsHiddenEnabled = true; // hides {@ and @} delimiters in LP / Reading View
	commentBracketFormattingEnabled = true; // applies tag color to the bracket portion (LP only)
	commentsHiddenEnabled = false; // hides the entire comment — brackets and text
	commentsFormattingEnabled = true; // applies tag color to the comment text content

	lastUsedIdentifier: string | null = null;
	// Set for the duration of a runCommand(..., { silent: true }) call so the
	// invoked toggle command's own Notice is skipped (sidebar button clicks).
	private suppressNextNotice = false;

	readonly editorViews = new Set<EditorView>();

	private fileAnnotations: Map<string, Annotation[]> = new Map();
	private fileComments: Map<string, ParsedComment[]> = new Map();
	// workspace.getActiveFile() can transiently return null when focus moves
	// to a sidebar leaf (e.g. clicking the SB switch button) — sidebars fall
	// back to this so their content doesn't blank out mid-switch.
	private lastActiveMarkdownFile: TFile | null = null;
	private debouncedRefresh = debounce(() => this._refreshSidebar(), 150, true);

	async onload() {
		await this.loadSettings();

		this.addSettingTab(new AnnotationManagerSettingTab(this.app, this));

		this.registerEditorExtension(createAnnotationViewPlugin(this));
		this.registerEditorExtension(createCommentDecorationViewPlugin(this));
		this.registerMarkdownPostProcessor((el) => {
			this.processReadingView(el);
		});

		this.registerView(SIDEBAR_VIEW_TYPE, (leaf) => new AnnotationSidebarView(leaf, this));
		this.registerView(COMMENT_SIDEBAR_VIEW_TYPE, (leaf) => new CommentSidebarView(leaf, this));

		// Left ribbon icon
		this.addRibbonIcon('message-square', 'Annotation Manager: show annotations', () => {
			void this.toggleSidebar();
		});

		this.addCommand({
			id: 'show-annotations-sidebar',
			name: 'Show annotations sidebar',
			callback: () => this.toggleSidebar(),
		});

		this.addCommand({
			id: 'show-comments-sidebar',
			name: 'Show comments sidebar',
			callback: () => this.toggleCommentSidebar(),
		});

		this.addCommand({
			id: 'add-comment',
			name: 'Add comment',
			editorCallback: (editor: Editor) => {
				if (this.commentsHiddenEnabled) {
					this.commentsHiddenEnabled = false;
					this.settings.commentsHiddenEnabled = false;
					void this.saveSettings();
					this.bumpStyleVersion();
				}

				if (this.settings.commentAutoInheritAdjacentTag) {
					const fromOffset = editor.posToOffset(editor.getCursor('from'));
					const source = parseAnnotations(editor.getValue()).find((a) => a.to === fromOffset);
					if (source) {
						const id = source.child ? `${source.parent}/${source.child}` : source.parent;
						this.insertComment(editor, id);
						return;
					}
				}

				new IdentifierSuggestModal(
					this.app,
					this,
					(id) => this.insertComment(editor, id),
					true,
				).open();
			},
		});

		this.addCommand({
			id: 'apply-identifier',
			name: 'Apply identifier to selection',
			editorCallback: (editor: Editor) => {
				new IdentifierSuggestModal(this.app, this, (id) => {
					this.lastUsedIdentifier = id;
					const selected = editor.getSelection();
					if (selected) {
						editor.replaceSelection(`{={${id}}${selected}=}`);
					} else {
						const cursor = editor.getCursor();
						const snippet = `{={${id}}=}`;
						editor.replaceRange(snippet, cursor);
						// Place cursor between } and =}
						editor.setCursor({ line: cursor.line, ch: cursor.ch + snippet.length - 2 });
					}
				}).open();
			},
		});

		this.addCommand({
			id: 'comment-and-annotate',
			name: 'Comment & annotate',
			editorCallback: (editor: Editor) => {
				const selected = editor.getSelection();
				if (!selected) {
					new Notice('Select text to use comment & annotation');
					return;
				}
				const from = editor.getCursor('from');
				new IdentifierSuggestModal(this.app, this, (id) => {
					this.lastUsedIdentifier = id;
					const annotationPart = `{={${id}}${selected}=}`;
					// No explicit tag here: the comment is zero-space adjacent to the
					// annotation above, so resolveCommentTags already inherits its tag —
					// embedding it again would just duplicate the identifier.
					const commentPart = `{@@}`;
					editor.replaceSelection(annotationPart + commentPart);
					// Place cursor inside the empty adjacent comment, between {@ and @}
					const fromOffset = editor.posToOffset(from);
					const cursorOffset = fromOffset + annotationPart.length + commentPart.length - 2;
					editor.setCursor(editor.offsetToPos(cursorOffset));
					editor.focus();
				}).open();
			},
		});

		this.addCommand({
			id: 'apply-last-identifier',
			name: 'Apply last identifier to selection',
			editorCallback: (editor: Editor) => {
				const id = this.lastUsedIdentifier;
				if (!id) {
					new Notice('No identifier has been used yet. Use "Apply identifier to selection" first.');
					return;
				}
				const selected = editor.getSelection();
				if (selected) {
					editor.replaceSelection(`{={${id}}${selected}=}`);
				} else {
					const cursor = editor.getCursor();
					const snippet = `{={${id}}=}`;
					editor.replaceRange(snippet, cursor);
					editor.setCursor({ line: cursor.line, ch: cursor.ch + snippet.length - 2 });
				}
			},
		});

		this.addCommand({
			id: 'toggle-syntax-hiding',
			name: 'Toggle annotation bracket visibility',
			callback: () => {
				this.syntaxHidingEnabled = !this.syntaxHidingEnabled;
				this.settings.syntaxHidingEnabled = this.syntaxHidingEnabled;
				void this.saveSettings();
				this.bumpStyleVersion();
				this.refreshSidebar();
				if (!this.suppressNextNotice) {
					new Notice(`Annotation brackets ${this.syntaxHidingEnabled ? 'hidden' : 'visible'}`);
				}
			},
		});

		this.addCommand({
			id: 'toggle-identifier-formatting',
			name: 'Toggle annotation bracket formatting',
			callback: () => {
				this.identifierFormattingEnabled = !this.identifierFormattingEnabled;
				this.settings.identifierFormattingEnabled = this.identifierFormattingEnabled;
				void this.saveSettings();
				this.bumpStyleVersion();
				this.refreshSidebar();
				if (!this.suppressNextNotice) {
					new Notice(
						`Annotation bracket/identifier formatting ${this.identifierFormattingEnabled ? 'enabled' : 'disabled'}`,
					);
				}
			},
		});

		this.addCommand({
			id: 'toggle-text-formatting',
			name: 'Toggle annotation text formatting',
			callback: () => {
				this.textFormattingEnabled = !this.textFormattingEnabled;
				this.settings.textFormattingEnabled = this.textFormattingEnabled;
				void this.saveSettings();
				this.bumpStyleVersion();
				this.refreshSidebar();
				if (!this.suppressNextNotice) {
					new Notice(
						`Annotation text formatting ${this.textFormattingEnabled ? 'enabled' : 'disabled'}`,
					);
				}
			},
		});

		this.addCommand({
			id: 'toggle-comment-brackets',
			name: 'Toggle comment bracket visibility',
			callback: () => {
				this.commentBracketsHiddenEnabled = !this.commentBracketsHiddenEnabled;
				this.settings.commentBracketsHiddenEnabled = this.commentBracketsHiddenEnabled;
				void this.saveSettings();
				this.bumpStyleVersion();
				this.refreshSidebar();
				if (!this.suppressNextNotice) {
					new Notice(
						`Comment brackets ${this.commentBracketsHiddenEnabled ? 'hidden' : 'visible'}`,
					);
				}
			},
		});

		this.addCommand({
			id: 'toggle-comment-bracket-formatting',
			name: 'Toggle comment bracket formatting',
			callback: () => {
				this.commentBracketFormattingEnabled = !this.commentBracketFormattingEnabled;
				this.settings.commentBracketFormattingEnabled = this.commentBracketFormattingEnabled;
				void this.saveSettings();
				this.bumpStyleVersion();
				this.refreshSidebar();
				if (!this.suppressNextNotice) {
					new Notice(
						`Comment bracket formatting ${this.commentBracketFormattingEnabled ? 'enabled' : 'disabled'}`,
					);
				}
			},
		});

		this.addCommand({
			id: 'toggle-comments-visibility',
			name: 'Toggle comment text visibility',
			callback: () => {
				this.commentsHiddenEnabled = !this.commentsHiddenEnabled;
				this.settings.commentsHiddenEnabled = this.commentsHiddenEnabled;
				void this.saveSettings();
				this.bumpStyleVersion();
				this.refreshSidebar();
				if (!this.suppressNextNotice) {
					new Notice(`Comments ${this.commentsHiddenEnabled ? 'hidden' : 'visible'}`);
				}
			},
		});

		this.addCommand({
			id: 'toggle-comments-formatting',
			name: 'Toggle comment text formatting',
			callback: () => {
				this.commentsFormattingEnabled = !this.commentsFormattingEnabled;
				this.settings.commentsFormattingEnabled = this.commentsFormattingEnabled;
				void this.saveSettings();
				this.bumpStyleVersion();
				this.refreshSidebar();
				if (!this.suppressNextNotice) {
					new Notice(
						`Comment text formatting ${this.commentsFormattingEnabled ? 'enabled' : 'disabled'}`,
					);
				}
			},
		});

		this.registerEvent(
			this.app.workspace.on('editor-menu', (menu: Menu, editor: Editor) => {
				const selected = editor.getSelection();
				if (!selected) return;

				const ids = this.collectIdentifiers();
				if (ids.length === 0) return;

				menu.addSeparator();
				menu.addItem((item) => {
					item.setTitle('Annot format');
					item.setIcon('tag');
					const submenu = (item as MenuItemWithSubmenu).setSubmenu();
					for (const id of ids) {
						submenu.addItem((sub) => {
							sub.setTitle(id);
							sub.onClick(() => {
								this.lastUsedIdentifier = id;
								editor.replaceSelection(`{={${id}}${selected}=}`);
							});
						});
					}
				});
			}),
		);

		this.app.workspace.onLayoutReady(async () => {
			this.updateLastActiveMarkdownFile(this.app.workspace.getActiveFile());
			await this.indexAllFiles();

			this.setupDataviewIntegration();
			this.addRightSidebarButton();

			// Open the AM sidebar in the right panel if it has never been opened
			// so it appears as an accessible tab
			const leaves = this.app.workspace.getLeavesOfType(SIDEBAR_VIEW_TYPE);
			if (leaves.length === 0) {
				const leaf = this.app.workspace.getRightLeaf(false);
				if (leaf) await leaf.setViewState({ type: SIDEBAR_VIEW_TYPE });
			}
		});

		this.registerEvent(
			this.app.vault.on('modify', async (file) => {
				if (file instanceof TFile && file.extension === 'md') {
					await this.indexFile(file);
					this.injectDataviewMetadata(file);
					this.debouncedRefresh();
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('delete', (file) => {
				if (file instanceof TFile) {
					this.fileAnnotations.delete(file.path);
					this.fileComments.delete(file.path);
					this.debouncedRefresh();
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('rename', async (file, oldPath) => {
				if (file instanceof TFile && file.extension === 'md') {
					this.fileAnnotations.delete(oldPath);
					this.fileComments.delete(oldPath);
					await this.indexFile(file);
					this.injectDataviewMetadata(file);
					this.debouncedRefresh();
				}
			}),
		);

		// Both sidebars are scoped to the active file — refresh when it changes.
		this.registerEvent(
			this.app.workspace.on('file-open', (file) => {
				this.updateLastActiveMarkdownFile(file);
				this.debouncedRefresh();
			}),
		);
	}

	private updateLastActiveMarkdownFile(file: TFile | null): void {
		if (file && file.extension === 'md') this.lastActiveMarkdownFile = file;
	}

	async loadSettings() {
		// migrateSettings also converts data saved by older versions (single
		// per-identifier style, comment delimiter/content blocks, config-file
		// fields) into the current model.
		this.settings = migrateSettings(await this.loadData());
		this.syntaxHidingEnabled = this.settings.syntaxHidingEnabled;
		this.identifierFormattingEnabled = this.settings.identifierFormattingEnabled;
		this.textFormattingEnabled = this.settings.textFormattingEnabled;
		this.commentBracketsHiddenEnabled = this.settings.commentBracketsHiddenEnabled;
		this.commentBracketFormattingEnabled = this.settings.commentBracketFormattingEnabled;
		this.commentsHiddenEnabled = this.settings.commentsHiddenEnabled;
		this.commentsFormattingEnabled = this.settings.commentsFormattingEnabled;
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	getAllAnnotations(): Map<string, Annotation[]> {
		return this.fileAnnotations;
	}

	getAllComments(): Map<string, ParsedComment[]> {
		return this.fileComments;
	}

	// Prefer the true active file, but fall back to the last known one when
	// focus is on a sidebar leaf (see lastActiveMarkdownFile).
	getActiveMarkdownFile(): TFile | null {
		const active = this.app.workspace.getActiveFile();
		return active && active.extension === 'md' ? active : this.lastActiveMarkdownFile;
	}

	hasAnyEntries(filePath: string | null): boolean {
		if (!filePath) return false;
		return (
			!!this.fileAnnotations.get(filePath)?.length || !!this.fileComments.get(filePath)?.length
		);
	}

	refreshSidebar(): void {
		this.debouncedRefresh();
	}

	private _refreshSidebar(): void {
		this.app.workspace.getLeavesOfType(SIDEBAR_VIEW_TYPE).forEach((leaf) => {
			if (leaf.view instanceof AnnotationSidebarView) {
				leaf.view.render();
			}
		});
		this.app.workspace.getLeavesOfType(COMMENT_SIDEBAR_VIEW_TYPE).forEach((leaf) => {
			if (leaf.view instanceof CommentSidebarView) {
				leaf.view.render();
			}
		});
	}

	private async toggleSidebar(): Promise<void> {
		await this.toggleSidebarView(SIDEBAR_VIEW_TYPE);
	}

	private async toggleCommentSidebar(): Promise<void> {
		await this.toggleSidebarView(COMMENT_SIDEBAR_VIEW_TYPE);
	}

	// Closes the sidebar the SB button was clicked from and opens/reveals the
	// other one — a true switch, unlike toggleSidebarView's open-or-reveal.
	async switchToOtherSidebar(fromType: string): Promise<void> {
		const toType = fromType === SIDEBAR_VIEW_TYPE ? COMMENT_SIDEBAR_VIEW_TYPE : SIDEBAR_VIEW_TYPE;
		this.app.workspace.getLeavesOfType(fromType).forEach((leaf) => leaf.detach());
		await this.toggleSidebarView(toType);
	}

	// Runs a plugin command by its unprefixed id (e.g. 'toggle-text-formatting'),
	// for the sidebar toggle-button rows. Obsidian's command execution API is
	// undocumented/internal, hence the local cast. `silent` skips that command's
	// own Notice — used for sidebar button clicks, but not Command Palette/hotkey.
	runCommand(id: string, opts?: { silent?: boolean }): void {
		const commands = (
			this.app as unknown as { commands: { executeCommandById(id: string): boolean } }
		).commands;
		if (opts?.silent) this.suppressNextNotice = true;
		try {
			commands.executeCommandById(`${this.manifest.id}:${id}`);
		} finally {
			this.suppressNextNotice = false;
		}
	}

	private async toggleSidebarView(viewType: string): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(viewType);
		if (existing.length && existing[0]) {
			await this.app.workspace.revealLeaf(existing[0]);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (leaf) {
			await leaf.setViewState({ type: viewType });
			await this.app.workspace.revealLeaf(leaf);
		}
	}

	// Inject a toggle button into the right sidebar.
	// Tries three approaches in order and uses the first that succeeds.
	private addRightSidebarButton(): void {
		const workspaceInternals = this.app.workspace as unknown as WorkspaceInternals;

		// Approach 1: Obsidian's rightRibbon internal API
		try {
			const rightRibbon = workspaceInternals.rightRibbon;
			if (rightRibbon?.containerEl) {
				const btn = rightRibbon.containerEl.createEl('div', {
					cls: 'side-dock-ribbon-action',
					attr: { 'aria-label': 'Annotation Manager: show annotations' },
				});
				setIcon(btn, 'message-square');
				btn.addEventListener('click', () => {
					void this.toggleSidebar();
				});
				this.register(() => btn.remove());
				return;
			}
		} catch (e) {
			console.warn('Annotation Manager: rightRibbon button injection failed', e);
		}

		// Approach 2: querySelector for the right ribbon DOM element
		try {
			const ribbonEl = activeDocument.querySelector<HTMLElement>('.workspace-ribbon.mod-right');
			if (ribbonEl) {
				const btn = ribbonEl.createEl('div', {
					cls: 'side-dock-ribbon-action',
					attr: { 'aria-label': 'Annotation Manager: show annotations' },
				});
				setIcon(btn, 'message-square');
				btn.addEventListener('click', () => {
					void this.toggleSidebar();
				});
				this.register(() => btn.remove());
				return;
			}
		} catch (e) {
			console.warn('Annotation Manager: right ribbon DOM button injection failed', e);
		}

		// Approach 3: append to the right split container
		try {
			const containerEl = workspaceInternals.rightSplit?.containerEl;
			if (containerEl) {
				const btn = containerEl.createEl('div', {
					cls: 'cc-right-panel-btn',
					attr: {
						'aria-label': 'Annotation Manager: show annotations',
						title: 'Annotation Manager',
					},
				});
				setIcon(btn, 'message-square');
				btn.addEventListener('click', () => {
					void this.toggleSidebar();
				});
				this.register(() => btn.remove());
			}
		} catch (e) {
			console.warn('Annotation Manager: right split button injection failed', e);
		}
	}

	// Called by settings and toggle commands to rebuild styles and refresh all views.
	bumpStyleVersion() {
		this.styleVersion++;
		this.app.workspace.updateOptions();
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				leaf.view.previewMode.rerender(true);
			}
		});
		// Dispatch a no-op transaction to every tracked CM editor so ViewPlugins
		// detect the styleVersion bump and rebuild decorations immediately.
		for (const view of this.editorViews) {
			view.dispatch({});
		}
	}

	private insertComment(editor: Editor, id: string): void {
		const idPart = id ? `{${id}}` : '';

		const selected = editor.getSelection();
		if (selected) {
			const from = editor.getCursor('from');
			const fromOffset = editor.posToOffset(from);
			const annotations = parseAnnotations(editor.getValue());
			const adjacentToAnnotation = annotations.some((a) => a.to === fromOffset);
			const needsSpacer =
				!id && adjacentToAnnotation && !this.settings.commentAutoInheritAdjacentTag;
			const prefix = needsSpacer ? ' ' : '';
			editor.replaceSelection(`${prefix}{@${idPart}${selected}@}`);
			editor.focus();
			return;
		}

		const cursor = editor.getCursor();
		// Single blank space before and after the inserted marker.
		const snippet = ` {@${idPart}@} `;
		editor.replaceRange(snippet, cursor);
		// Place cursor between the two '@' symbols (snippet ends with '@} ')
		editor.setCursor({ line: cursor.line, ch: cursor.ch + snippet.length - 3 });
		editor.focus();
	}

	private collectIdentifiers(): string[] {
		const ids = new Set<string>();
		for (const key of Object.keys(this.settings.identifierStyles)) {
			if (!key.endsWith('/*')) ids.add(key);
		}
		for (const anns of this.fileAnnotations.values()) {
			for (const ann of anns) {
				ids.add(ann.child ? `${ann.parent}/${ann.child}` : ann.parent);
			}
		}
		return [...ids].sort();
	}

	private processReadingView(el: HTMLElement) {
		const text = el.textContent ?? '';
		if (!text.includes('{=') && !text.includes('{@')) return;

		const walker = activeDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
		const toReplace: Text[] = [];
		let node: Node | null;

		while ((node = walker.nextNode())) {
			const value = (node as Text).nodeValue;
			if (value?.includes('{=') || value?.includes('{@')) {
				toReplace.push(node as Text);
			}
		}

		for (const textNode of toReplace) {
			const parent = textNode.parentNode as Element | null;
			if (!parent) continue;
			if (parent.tagName === 'CODE' || parent.tagName === 'PRE') continue;

			// Build replacement DOM nodes directly from the raw text. Text content
			// goes through createTextNode/Obsidian's typed builders, so note content
			// can never be re-parsed as markup (no innerHTML, no XSS surface).
			const frag = this.buildReadingFragment(textNode.nodeValue ?? '');
			if (frag) parent.replaceChild(frag, textNode);
		}
	}

	// Annotation pattern: {={parent/child}content=}  or  {={parent}content=}
	private static readonly READING_ANNOTATION = /\{=\{([^/}\s]+)(?:\/([^}\s]+))?}([\s\S]*?)=}/g;

	// Combined pattern: annotation groups are 1-3, comment groups are 4-6.
	// Exactly one side's groups are defined per match (m[1] !== undefined => annotation).
	private static readonly READING_COMBINED = new RegExp(
		`${AnnotationManagerPlugin.READING_ANNOTATION.source}|${COMMENT_PATTERN.source}`,
		'g',
	);

	// Returns a fragment of mixed text + styled spans, or null when nothing in the
	// text would be transformed (so the original text node is left untouched).
	private buildReadingFragment(value: string): DocumentFragment | null {
		const doAnnotations = this.syntaxHidingEnabled;
		const doComments = this.commentBracketsHiddenEnabled || this.commentsHiddenEnabled;
		if (!doAnnotations && !doComments) return null;

		const frag = activeDocument.createDocumentFragment();
		let changed = false;
		let lastIndex = 0;
		let lastAnnotationEnd = -1;
		let lastAnnotationTag: { parent: string; child: string } | null = null;
		const theme = isDarkTheme() ? 'dark' : 'light';

		const re = new RegExp(AnnotationManagerPlugin.READING_COMBINED.source, 'g');
		let m: RegExpExecArray | null;
		while ((m = re.exec(value)) !== null) {
			const isAnnotation = m[1] !== undefined;

			if (isAnnotation) {
				const parent = m[1] ?? '';
				const child = m[2] ?? '';
				const annEnd = m.index + m[0].length;

				if (doAnnotations) {
					if (m.index > lastIndex) {
						frag.appendChild(activeDocument.createTextNode(value.slice(lastIndex, m.index)));
					}
					const span = createSpan({ cls: 'cc-annotation' });
					if (this.textFormattingEnabled) {
						const style = resolvedStyle(parent, child, this.settings.identifierStyles);
						if (style) this.applyInlineStyle(span, effectivePartColors(style, theme, 'text'));
					}
					span.appendChild(activeDocument.createTextNode((m[3] ?? '').trim()));
					frag.appendChild(span);
					lastIndex = annEnd;
					changed = true;
				}

				// Tracked for comment tag inheritance regardless of doAnnotations.
				lastAnnotationEnd = annEnd;
				lastAnnotationTag = { parent, child };
			} else {
				let parent = m[4] ?? '';
				let child = m[5] ?? '';
				if (!parent && m.index === lastAnnotationEnd && lastAnnotationTag) {
					parent = lastAnnotationTag.parent;
					child = lastAnnotationTag.child;
				}

				if (doComments) {
					if (m.index > lastIndex) {
						frag.appendChild(activeDocument.createTextNode(value.slice(lastIndex, m.index)));
					}
					if (!this.commentsHiddenEnabled) {
						const span = createSpan({ cls: 'cc-comment' });
						if (this.commentsFormattingEnabled && parent) {
							const style = resolvedStyle(parent, child, this.settings.identifierStyles);
							if (style) this.applyInlineStyle(span, effectivePartColors(style, theme, 'text'));
						}
						span.appendChild(activeDocument.createTextNode((m[6] ?? '').trim()));
						frag.appendChild(span);
					}
					lastIndex = m.index + m[0].length;
					changed = true;
				}
			}
		}
		if (lastIndex < value.length) {
			frag.appendChild(activeDocument.createTextNode(value.slice(lastIndex)));
		}

		return changed ? frag : null;
	}

	private applyInlineStyle(el: HTMLElement, style: EffectiveColors): void {
		const css: Partial<CSSStyleDeclaration> = {};
		if (style.fontColor) css.color = style.fontColor;
		if (style.backgroundColor) css.backgroundColor = style.backgroundColor;
		if (isValidFontSize(style.fontSize)) css.fontSize = style.fontSize.trim();
		el.setCssStyles(css);
	}

	// Notes with tags that `rename` changes, and how many tags that is. Reads the
	// files rather than the index, so a note that was never indexed counts too.
	async findTagsToRename(
		rename: (tag: string) => string | null,
	): Promise<{ files: TFile[]; count: number }> {
		const files: TFile[] = [];
		let count = 0;
		for (const file of this.app.vault.getMarkdownFiles()) {
			try {
				const found = renameTags(await this.app.vault.cachedRead(file), rename).count;
				if (found > 0) files.push(file);
				count += found;
			} catch (e) {
				console.warn(`Annotation Manager: could not read ${file.path}`, e);
			}
		}
		return { files, count };
	}

	// Every tag written in any note.
	async findTagsInNotes(): Promise<string[]> {
		const tags = new Set<string>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			try {
				for (const tag of tagsIn(await this.app.vault.cachedRead(file))) tags.add(tag);
			} catch (e) {
				console.warn(`Annotation Manager: could not read ${file.path}`, e);
			}
		}
		return [...tags].sort();
	}

	// Returns the tags changed and the notes that could not be written.
	async renameTagsInFiles(
		files: TFile[],
		rename: (tag: string) => string | null,
	): Promise<{ count: number; failed: string[] }> {
		let count = 0;
		const failed: string[] = [];
		for (const file of files) {
			try {
				let changed = 0;
				await this.app.vault.process(file, (content) => {
					const result = renameTags(content, rename);
					changed = result.count;
					return result.content;
				});
				count += changed;
			} catch (e) {
				failed.push(file.path);
				console.warn(`Annotation Manager: could not update ${file.path}`, e);
			}
		}
		return { count, failed };
	}

	private async indexAllFiles() {
		const files = this.app.vault.getMarkdownFiles();
		await Promise.all(files.map((f) => this.indexFile(f)));
		this._refreshSidebar();
	}

	private async indexFile(file: TFile) {
		try {
			const content = await this.app.vault.cachedRead(file);
			const annotations = parseAnnotations(content);
			this.fileAnnotations.set(file.path, annotations);
			this.fileComments.set(file.path, resolveCommentTags(parseComments(content), annotations));
		} catch (e) {
			// One unreadable file must not abort indexAllFiles' Promise.all
			console.warn(`Annotation Manager: failed to index ${file.path}`, e);
		}
	}

	// ── Dataview integration ─────────────────────────────────────────────────

	private setupDataviewIntegration() {
		const dv = (this.app as unknown as AppInternals).plugins?.plugins?.['dataview'];
		if (!dv) return;

		this.registerEvent(
			(this.app.metadataCache as unknown as MetadataCacheInternals).on(
				'dataview:metadata-change',
				(type, file) => {
					if (type === 'update' && file instanceof TFile) {
						this.injectDataviewMetadata(file);
					}
				},
			),
		);

		for (const file of this.app.vault.getMarkdownFiles()) {
			this.injectDataviewMetadata(file);
		}
	}

	injectDataviewMetadata(file: TFile) {
		const dv = (this.app as unknown as AppInternals).plugins?.plugins?.['dataview'];
		const pages = dv?.api?.index?.pages;
		if (!pages) return;

		const page = pages.get(file.path);
		if (!page) return;

		const annotations = this.fileAnnotations.get(file.path) ?? [];
		if (annotations.length > 0) {
			page.fields.set(
				'cc',
				annotations.map((a) => ({
					parent: a.parent,
					child: a.child,
					text: a.text,
					line: a.line,
				})),
			);
		} else {
			page.fields.delete('cc');
		}
	}
}

// ── Identifier picker modal ────────────────────────────────────────────────

class IdentifierSuggestModal extends SuggestModal<string> {
	constructor(
		app: App,
		private plugin: AnnotationManagerPlugin,
		private onChoose: (id: string) => void,
		private allowBlank = false,
	) {
		super(app);
		this.setPlaceholder('Type to filter identifiers…');
	}

	getSuggestions(query: string): string[] {
		const ids = new Set<string>();

		for (const key of Object.keys(this.plugin.settings.identifierStyles)) {
			ids.add(key);
		}
		for (const anns of this.plugin.getAllAnnotations().values()) {
			for (const ann of anns) {
				ids.add(ann.child ? `${ann.parent}/${ann.child}` : ann.parent);
			}
		}

		const q = query.toLowerCase();
		const filtered = [...ids].sort().filter((id) => !q || id.toLowerCase().includes(q));
		// Blank ("no identifier") option is always first, and only offered
		// while the query is empty.
		return this.allowBlank && !q ? ['', ...filtered] : filtered;
	}

	renderSuggestion(id: string, el: HTMLElement): void {
		const row = el.createDiv({ cls: 'cc-suggest-row' });
		if (id === '') {
			row.createEl('span', { text: 'No tag', cls: 'cc-suggest-id cc-suggest-blank' });
			return;
		}
		row.createEl('span', { text: id, cls: 'cc-suggest-id' });
		if (this.plugin.settings.identifierStyles[id]) {
			row.createEl('span', { text: 'Styled', cls: 'cc-suggest-badge' });
		}
	}

	onChooseSuggestion(id: string): void {
		this.onChoose(id);
	}
}
