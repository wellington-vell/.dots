// What a view remembers about the markdown it draws, and the callbacks renderMarkdownBlocks() needs to change it:
// folded parts, expanded or wrapped code, scrolled tables, diagrams shown as source, and "copied" marks.

export function initBlocks(view) {
  view.openDetails = new Map(); // detKey -> boolean (overrides default open attr)
  view.expandedCode = new Set();
  view.wrappedCode = new Set();
  view.mermaidSourceMode = new Set();
  view.tableScrollX = new Map();
  view.tableDrag = null;
  view.copiedKey = null;
  view._hiRequested = new Set();
  view._mmdRequested = new Set();
}

export function copyWithFeedback(view, key, text, cx) {
  if (!text) return;
  cx.write_to_clipboard(String(text));
  view.copiedKey = key;
  cx.notify();
  cx.timer.after(1500, (cx) => {
    if (view.copiedKey === key) {
      view.copiedKey = null;
      cx.notify();
    }
  });
}

export function blockActions(view, openLightbox) {
  return {
    openDetails: view.openDetails,
    expandedCode: view.expandedCode,
    toggleExpandCode: (codeId, cx2) => {
      if (view.expandedCode.has(codeId)) view.expandedCode.delete(codeId);
      else view.expandedCode.add(codeId);
      cx2.notify();
    },
    wrappedCode: view.wrappedCode,
    toggleWrapCode: (codeId, cx2) => {
      if (view.wrappedCode.has(codeId)) view.wrappedCode.delete(codeId);
      else view.wrappedCode.add(codeId);
      cx2.notify();
    },
    mermaidSourceMode: view.mermaidSourceMode,
    toggleMermaidMode: (mmdId, cx2) => {
      if (view.mermaidSourceMode.has(mmdId)) view.mermaidSourceMode.delete(mmdId);
      else view.mermaidSourceMode.add(mmdId);
      cx2.notify();
    },
    tableScrollX: view.tableScrollX,
    tableDrag: view.tableDrag,
    onSetTableScroll: (tblId, nextX, maxScroll, cx2) => {
      const clamped = Math.max(0, Math.min(maxScroll, Math.round(nextX)));
      if ((view.tableScrollX.get(tblId) ?? 0) !== clamped) {
        view.tableScrollX.set(tblId, clamped);
        cx2.notify();
      }
    },
    onScrollTableBy: (tblId, deltaX, maxScroll, cx2) => {
      const cur = view.tableScrollX.get(tblId) ?? 0;
      const clamped = Math.max(0, Math.min(maxScroll, Math.round(cur + deltaX)));
      if (clamped !== cur) {
        view.tableScrollX.set(tblId, clamped);
        cx2.notify();
      }
    },
    onStartTableDrag: (dragState, cx2) => {
      view.tableDrag = dragState;
      if (cx2) cx2.notify();
    },
    onEndTableDrag: (cx2) => {
      if (!view.tableDrag) return;
      view.tableDrag = null;
      if (cx2) cx2.notify();
    },
    onOpenMermaidLightbox: (mmd) => {
      if (!mmd?.relPath) return;
      openLightbox({
        kind: "image",
        url: mmd.relPath,
        relPath: mmd.relPath,
        absPath: mmd.absPath,
        width: mmd.width || 720,
        height: mmd.height || 360,
        alt: "Mermaid diagram",
        label: "Mermaid diagram",
      });
    },
    copiedKey: view.copiedKey,
    onCopyCode: (key, code, cx2) => copyWithFeedback(view, key, code, cx2),
  };
}
