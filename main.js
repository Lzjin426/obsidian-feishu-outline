const { Plugin, Component, MarkdownView, MarkdownRenderer } = require("obsidian");

/** Use source positions as identity: two headings may have identical text. */
function outlineEntries(headings, source) {
  const lines = typeof source === "string" ? source.split("\n") : null;
  const valid = (headings || []).filter((h) =>
    typeof h.heading === "string" && Number.isInteger(h.level) &&
    h.level >= 1 && h.level <= 6 && Number.isInteger(h.position?.start?.line) &&
    h.position.start.line >= 0
  ).slice().sort((a, b) => a.position.start.line - b.position.start.line);
  const parents = [];
  return valid.map((h) => {
    while (parents.length && parents[parents.length - 1] >= h.level) parents.pop();
    const line = h.position.start.line;
    // Other plugins can normalize cached heading text as Markdown, removing
    // underscores inside LaTeX. Keep cache positions but render the source.
    const raw = lines?.[line];
    const atx = raw?.match(/^ {0,3}#{1,6}(?:[\t ]+|$)(.*)$/);
    const setext = raw !== undefined && /^ {0,3}(?:=+|-+)[\t ]*$/.test(lines?.[line + 1] || "");
    const text = atx ? atx[1].replace(/[\t ]+#+[\t ]*$/, "").trim()
      : setext ? raw.trim() : h.heading;
    const entry = { text, line, level: h.level, depth: parents.length };
    parents.push(h.level);
    return entry;
  });
}

function activeHeadingIndex(entries, line) {
  if (!entries.length || !Number.isFinite(line)) return -1;
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    // Pixel rounding can report e.g. 95.998 after applying line 96.
    if (entries[mid].line <= line + 0.005) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}

function outlineSignature(path, entries) {
  return JSON.stringify([path, entries.map((h) => [h.line, h.level, h.text])]);
}

/** Reserve only the space the existing centered page cannot supply. */
function outlineInset(edge, bodyLeft, padding) {
  return Math.max(0, Math.min(2 * (edge - bodyLeft), edge - padding));
}

function outlinePanelWidth(preferredWidth, gutter) {
  // Keep room for the heading text after indentation and row padding.
  return Math.min(preferredWidth, Math.max(220, Math.floor(gutter)));
}

function createIcon(doc, kind) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.25");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = doc.createElementNS(ns, "path");
  path.setAttribute("d", kind === "close"
    ? "M7 3 2 8l5 5M13 3 8 8l5 5"
    : "M2 3.5h12M2 8h9M2 12.5h6");
  svg.append(path);
  return svg;
}

class OutlineOverlay extends Component {
  constructor(plugin, view) {
    super();
    this.plugin = plugin;
    this.view = view;
    this.doc = view.containerEl.ownerDocument;
    this.win = this.doc.defaultView;
    this.host = view.contentEl;
    this.entries = [];
    this.rows = [];
    this.signature = "";
    this.open = false;
    this.destroyed = false;
    this.active = -1;
    this.generation = 0;
    this.frame = null;
    this.renderComponent = null;
    this.layoutDirty = true;
    this.observedBodies = new Set();
    this.pendingScroll = null;
    this.pendingAnchor = null;
    this.navigation = null;
  }

  onload() {
    this.host.classList.add("fo-host");
    this.root = this.doc.createElement("div");
    this.root.className = "fo-root";
    this.root.dataset.open = "false";
    this.root.setAttribute("aria-label", "浮动大纲");

    this.trigger = this.doc.createElement("button");
    this.trigger.type = "button";
    this.trigger.className = "fo-trigger";
    this.trigger.setAttribute("aria-label", "展开目录");
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.append(createIcon(this.doc, "open"));

    this.panel = this.doc.createElement("nav");
    this.panel.className = "fo-panel";
    this.panel.hidden = true;
    this.panel.setAttribute("aria-label", "文档目录");
    this.panel.id = `fo-panel-${++pluginPanelId}`;
    this.trigger.setAttribute("aria-controls", this.panel.id);

    this.close = this.doc.createElement("button");
    this.close.type = "button";
    this.close.className = "fo-close";
    this.close.setAttribute("aria-label", "收起目录");
    this.close.append(createIcon(this.doc, "close"));

    this.title = this.doc.createElement("div");
    this.title.className = "fo-document-title";
    this.list = this.doc.createElement("div");
    this.list.className = "fo-list";
    this.panel.append(this.close, this.title, this.list);
    this.root.append(this.trigger, this.panel);
    this.host.append(this.root);

    this.registerDomEvent(this.trigger, "click", (e) => {
      e.preventDefault(); e.stopPropagation(); this.setOpen(true);
    });
    this.registerDomEvent(this.close, "click", (e) => {
      e.preventDefault(); e.stopPropagation(); this.setOpen(false, true);
    });
    this.registerDomEvent(this.trigger, "mouseenter", () => this.showTooltip());
    this.registerDomEvent(this.trigger, "mouseleave", () => this.hideTooltip());
    this.registerDomEvent(this.trigger, "focus", () => this.showTooltip());
    this.registerDomEvent(this.trigger, "blur", () => this.hideTooltip());
    this.registerDomEvent(this.root, "keydown", (e) => this.onKeyDown(e));
    this.registerDomEvent(this.list, "click", (e) => {
      const row = e.target.closest?.("button.fo-heading");
      if (!row || !this.list.contains(row)) return;
      e.preventDefault(); e.stopPropagation();
      this.navigate(Number(row.dataset.index));
    });
    // Capture scroll from either mode without binding to CodeMirror internals.
    this.registerDomEvent(this.host, "scroll", () => this.scheduleFrame(), { capture: true, passive: true });
    this.registerDomEvent(this.win, "resize", () => { this.hideTooltip(); this.scheduleFrame(true); });
    const widths = new WeakMap();
    const resize = new this.win.ResizeObserver((entries) => {
      let reflow = false;
      for (const entry of entries) {
        const width = entry.contentRect.width;
        if (Math.abs(width - (widths.get(entry.target) ?? -1)) > 0.5) reflow = true;
        widths.set(entry.target, width);
      }
      this.scheduleFrame(reflow);
    });
    this.resizeObserver = resize;
    resize.observe(this.host);
    this.register(() => resize.disconnect());
    this.refresh();
  }

  refresh() {
    if (this.destroyed || !this.view.file) return;
    const file = this.view.file;
    const entries = outlineEntries(this.plugin.app.metadataCache.getFileCache(file)?.headings, this.view.currentMode.get());
    const signature = outlineSignature(file.path, entries);
    this.title.textContent = file.basename;
    this.title.title = file.basename;
    this.root.dataset.path = file.path;
    if (signature !== this.signature) {
      this.navigation = null;
      this.signature = signature;
      this.entries = entries;
      this.active = -1;
      this.generation++;
      this.clearRenderedLabels();
      this.list.replaceChildren();
      this.rows = entries.map((entry, index) => {
        const row = this.doc.createElement("button");
        row.type = "button";
        row.className = "fo-heading";
        row.dataset.index = String(index);
        row.dataset.line = String(entry.line);
        row.style.setProperty("--fo-depth", String(entry.depth));
        row.title = entry.text;
        row.setAttribute("aria-label", entry.text);
        const label = this.doc.createElement("span");
        label.className = "fo-heading-label";
        label.textContent = entry.text;
        row.append(label);
        this.list.append(row);
        return row;
      });
      if (!entries.length) {
        const empty = this.doc.createElement("div");
        empty.className = "fo-empty";
        empty.textContent = "暂无标题";
        this.list.append(empty);
      }
      if (this.open) void this.renderLabels();
    }
    this.scheduleFrame(true);
  }

  clearRenderedLabels() {
    if (this.renderComponent) {
      this.removeChild(this.renderComponent);
      this.renderComponent = null;
    }
    this.renderedGeneration = -1;
  }

  async renderLabels() {
    const generation = this.generation;
    if (this.destroyed || this.renderedGeneration === generation) return;
    this.renderedGeneration = generation;
    const path = this.view.file.path;
    const component = this.addChild(new Component());
    this.renderComponent = component;
    // Bounded parallel rendering, only while the outline is open. Every batch
    // checks its generation so a fast note switch cannot show stale formulas.
    for (let start = 0; start < this.entries.length; start += 8) {
      if (this.destroyed || generation !== this.generation || !this.open) break;
      await Promise.all(this.entries.slice(start, start + 8).map(async (entry, offset) => {
        const row = this.rows[start + offset];
        const label = row.querySelector(".fo-heading-label");
        const rendered = this.doc.createElement("span");
        rendered.className = "fo-heading-label";
        try {
          // A leading word joiner keeps "1. Title" and similar heading text
          // from becoming a Markdown block list. Remove it after rendering.
          await MarkdownRenderer.render(this.plugin.app, `\u2060${entry.text}`, rendered, path, component);
          const firstText = this.doc.createTreeWalker(rendered, this.win.NodeFilter.SHOW_TEXT).nextNode();
          if (firstText?.data.startsWith("\u2060")) firstText.deleteData(0, 1);
          // Labels navigate to their own heading; embedded links must not
          // create a second click action or nested interactive controls.
          for (const anchor of rendered.querySelectorAll("a")) {
            const span = this.doc.createElement("span");
            span.append(...anchor.childNodes);
            anchor.replaceWith(span);
          }
          if (!this.destroyed && generation === this.generation && label.isConnected) label.replaceWith(rendered);
        } catch (error) {
          // Keep the original visible label when rendering fails.
          console.warn("[Feishu Outline] 标题渲染失败，已保留原文。", error);
        }
      }));
    }
    if (!this.destroyed && generation === this.generation && !this.open) {
      // Resume unfinished batches on the next open.
      this.clearRenderedLabels();
    }
    if (!this.destroyed && generation === this.generation && this.open) this.scheduleFrame(true);
  }

  layout() {
    const reading = this.view.getMode() === "preview";
    const body = this.host.querySelector(reading ? ".markdown-preview-sizer" : ".cm-sizer");
    const scroller = this.host.querySelector(reading ? ".markdown-preview-view" : ".cm-scroller");
    if (!body || !scroller || !this.host.clientWidth || !body.getBoundingClientRect().width) return;
    if (!this.observedBodies.has(body)) {
      this.observedBodies.add(body);
      this.resizeObserver.observe(body);
    }

    // Measure the theme's natural page first. Do not infer its original gutter
    // from an already narrowed page, which would make repeated resizes drift.
    this.host.style.setProperty("--fo-inset", "0px");
    this.host.classList.remove("fo-reflow");
    const hostBounds = this.host.getBoundingClientRect();
    const bodyLeft = body.getBoundingClientRect().left - hostBounds.left;
    const padding = parseFloat(this.win.getComputedStyle(scroller).paddingLeft) || 0;
    this.host.style.setProperty("--fo-base-padding", `${padding}px`);
    const gap = 16;
    const maxWidth = Math.min(300, hostBounds.width * 0.38);
    let edge = 32;
    if (this.open) {
      this.root.style.setProperty("--fo-panel-min-width", `${Math.min(120, maxWidth)}px`);
      this.root.style.setProperty("--fo-panel-max-width", `${maxWidth}px`);
      const preferredWidth = this.root.getBoundingClientRect().width;
      const width = outlinePanelWidth(preferredWidth, bodyLeft - gap);
      this.root.style.setProperty("--fo-panel-max-width", `${width}px`);
      edge = width + gap;
    }
    const inset = outlineInset(edge, bodyLeft, padding);
    this.host.style.setProperty("--fo-inset", `${inset}px`);
    this.host.classList.toggle("fo-reflow", inset > 0);
    this.root.style.setProperty("--fo-trigger-left", `${Math.min(12, Math.max(0, bodyLeft - 32))}px`);
  }

  position() {
    const area = this.view.getMode() === "preview"
      ? this.host.querySelector(".markdown-preview-view")
      : this.host.querySelector(".markdown-source-view .cm-scroller");
    if (!area || !area.getBoundingClientRect().height) return;
    const top = Math.max(0, area.getBoundingClientRect().top - this.host.getBoundingClientRect().top);
    this.root.style.setProperty("--fo-top", `${top}px`);
  }

  setOpen(open, returnFocus = false) {
    if (this.destroyed) return;
    this.pendingScroll = this.view.currentMode.getScroll();
    this.pendingAnchor = null;
    if (this.view.getMode() === "preview") {
      const area = this.host.querySelector(".markdown-preview-view");
      const top = area.getBoundingClientRect().top;
      const node = Array.from(this.host.querySelector(".markdown-preview-sizer")?.children || [])
        .find((node) => node.getBoundingClientRect().bottom > top && node.getBoundingClientRect().height);
      if (node) this.pendingAnchor = { node, top: node.getBoundingClientRect().top - top };
    }
    this.open = open;
    this.hideTooltip();
    this.root.dataset.open = String(open);
    this.trigger.hidden = open;
    this.trigger.setAttribute("aria-expanded", String(open));
    this.panel.hidden = !open;
    if (open) {
      this.refresh();
      void this.renderLabels();
      this.close.focus({ preventScroll: true });
    } else if (returnFocus) {
      this.trigger.focus({ preventScroll: true });
      this.hideTooltip();
    }
    this.scheduleFrame(true);
  }

  navigate(index) {
    const entry = this.entries[index];
    if (!entry || !this.view.file || this.destroyed) return;
    this.pendingScroll = null;
    this.pendingAnchor = null;
    // The public MarkdownSubView API uses source line positions in both
    // reading and editing mode, preserving the editor's cursor and selection.
    this.view.currentMode.applyScroll(entry.line);
    // Reading mode's line-to-pixel mapping is approximate. Once its virtual
    // renderer mounts the destination, align the actual heading as well.
    this.navigation = this.view.getMode() === "preview" ? { index, attempts: 0 } : null;
    this.setActive(index);
    this.scheduleFrame();
  }

  updateActive() {
    if (!this.view.currentMode || this.destroyed) return;
    const line = this.view.currentMode.getScroll();
    if (this.view.getMode() === "preview") {
      const top = this.host.querySelector(".markdown-preview-view").getBoundingClientRect().top;
      const headings = this.readingHeadings();
      const heading = headings.filter((node) => node.getBoundingClientRect().top <= top + 2).pop();
      if (heading) {
        const text = heading.getAttribute("data-heading");
        const matches = this.entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.text === text);
        if (matches.length) {
          matches.sort((a, b) => Math.abs(a.entry.line - line) - Math.abs(b.entry.line - line));
          this.setActive(matches[0].index);
          return;
        }
      }
    }
    this.setActive(activeHeadingIndex(this.entries, line));
  }

  readingHeadings() {
    return Array.from(this.host.querySelectorAll(".markdown-preview-sizer :is(h1,h2,h3,h4,h5,h6)[data-heading]"));
  }

  alignNavigation() {
    if (!this.navigation) return;
    if (this.view.getMode() !== "preview") { this.navigation = null; return; }
    const { index } = this.navigation;
    const area = this.host.querySelector(".markdown-preview-view");
    const top = area.getBoundingClientRect().top;
    const matches = this.readingHeadings().filter((node) => node.getAttribute("data-heading") === this.entries[index]?.text);
    matches.sort((a, b) => Math.abs(a.getBoundingClientRect().top - top) - Math.abs(b.getBoundingClientRect().top - top));
    if (matches.length) {
      area.scrollTop += matches[0].getBoundingClientRect().top - top;
      this.navigation = null;
    } else if (++this.navigation.attempts < 10) this.scheduleFrame();
    else this.navigation = null;
  }

  setActive(index) {
    if (index === this.active) return;
    if (this.rows[this.active]) {
      this.rows[this.active].classList.remove("is-active");
      this.rows[this.active].removeAttribute("aria-current");
    }
    this.active = index;
    const row = this.rows[index];
    if (row) {
      row.classList.add("is-active");
      row.setAttribute("aria-current", "location");
      if (this.open) {
        const rowBounds = row.getBoundingClientRect(), bounds = this.list.getBoundingClientRect();
        if (rowBounds.top < bounds.top) this.list.scrollTop -= bounds.top - rowBounds.top;
        else if (rowBounds.bottom > bounds.bottom) this.list.scrollTop += rowBounds.bottom - bounds.bottom;
      }
    }
  }

  scheduleFrame(reflow = false) {
    this.layoutDirty ||= reflow;
    if (this.destroyed || this.frame !== null) return;
    this.frame = this.win.requestAnimationFrame(() => {
      this.frame = null;
      if (this.destroyed) return;
      const reflow = this.layoutDirty;
      this.layoutDirty = false;
      if (reflow) this.layout();
      this.position();
      if (this.pendingScroll !== null) {
        // Let the editor measure the new line wrapping before restoring the
        // visible source position. Opening the outline must not lose your place.
        if (reflow) this.scheduleFrame();
        else {
          const anchor = this.pendingAnchor;
          if (anchor?.node.isConnected && this.view.getMode() === "preview") {
            const area = this.host.querySelector(".markdown-preview-view");
            area.scrollTop += anchor.node.getBoundingClientRect().top - area.getBoundingClientRect().top - anchor.top;
          } else this.view.currentMode.applyScroll(this.pendingScroll);
          this.pendingScroll = null;
          this.pendingAnchor = null;
        }
      }
      this.alignNavigation();
      this.updateActive();
    });
  }

  showTooltip() {
    if (this.open || this.destroyed || this.tooltip) return;
    const tip = this.doc.createElement("div");
    tip.className = "fo-tooltip";
    tip.textContent = "展开目录";
    tip.setAttribute("role", "tooltip");
    tip.id = `${this.panel.id}-tip`;
    this.doc.body.append(tip);
    this.tooltip = tip;
    this.trigger.setAttribute("aria-describedby", tip.id);
    const bounds = this.trigger.getBoundingClientRect();
    const left = Math.max(8, Math.min(bounds.left, this.win.innerWidth - tip.offsetWidth - 8));
    tip.style.left = `${left}px`;
    tip.style.top = `${Math.max(8, bounds.top - tip.offsetHeight - 8)}px`;
  }

  hideTooltip() {
    this.tooltip?.remove();
    this.tooltip = null;
    this.trigger?.removeAttribute("aria-describedby");
  }

  onKeyDown(event) {
    if (event.key === "Escape" && this.open) {
      event.preventDefault(); event.stopPropagation(); this.setOpen(false, true); return;
    }
    if (!this.open || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const focused = this.rows.indexOf(this.doc.activeElement);
    let index;
    if (event.key === "Home") index = 0;
    else if (event.key === "End") index = this.rows.length - 1;
    else index = Math.max(0, Math.min(this.rows.length - 1, focused + (event.key === "ArrowDown" ? 1 : -1)));
    if (this.rows[index]) {
      event.preventDefault(); this.rows[index].focus();
    }
  }

  onunload() {
    this.destroyed = true;
    this.generation++;
    if (this.frame !== null) this.win.cancelAnimationFrame(this.frame);
    this.hideTooltip();
    this.root?.remove();
    this.host.classList.remove("fo-host", "fo-reflow");
    this.host.style.removeProperty("--fo-inset");
    this.host.style.removeProperty("--fo-base-padding");
  }
}

let pluginPanelId = 0;

module.exports = class FeishuOutlinePlugin extends Plugin {
  static outlineEntries = outlineEntries;
  static activeHeadingIndex = activeHeadingIndex;
  static outlineSignature = outlineSignature;
  static outlineInset = outlineInset;
  static outlinePanelWidth = outlinePanelWidth;

  onload() {
    this.overlays = new Map();
    this.stopped = false;
    this.timer = null;
    for (const event of ["layout-change", "active-leaf-change", "file-open"]) {
      this.registerEvent(this.app.workspace.on(event, () => this.scheduleRefresh()));
    }
    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      for (const [view, overlay] of this.overlays) {
        if (view.file?.path === file.path) overlay.refresh();
      }
    }));
    this.registerEvent(this.app.vault.on("rename", () => this.scheduleRefresh()));
    this.addCommand({
      id: "toggle-outline",
      name: "展开／收起目录",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file) return false;
        if (!checking) {
          this.refresh();
          const overlay = this.overlays.get(view);
          overlay?.setOpen(!overlay.open, true);
        }
        return true;
      }
    });
    this.app.workspace.onLayoutReady(() => this.refresh());
  }

  scheduleRefresh() {
    if (this.stopped) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { this.timer = null; this.refresh(); }, 100);
  }

  refresh() {
    if (this.stopped) return;
    const views = new Set(this.app.workspace.getLeavesOfType("markdown")
      .map((leaf) => leaf.view).filter((view) => view instanceof MarkdownView && view.file));
    for (const [view, overlay] of this.overlays) {
      if (!views.has(view) || !view.containerEl.isConnected) {
        this.removeChild(overlay);
        this.overlays.delete(view);
      }
    }
    for (const view of views) {
      let overlay = this.overlays.get(view);
      if (!overlay && view.containerEl.isConnected) {
        overlay = this.addChild(new OutlineOverlay(this, view));
        this.overlays.set(view, overlay);
      }
      overlay?.refresh();
    }
  }

  onunload() {
    this.stopped = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.overlays.clear();
  }
};
