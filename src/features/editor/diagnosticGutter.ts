import { forEachDiagnostic } from "@codemirror/lint";
import { RangeSet, StateField, type EditorState } from "@codemirror/state";
import { gutter, GutterMarker } from "@codemirror/view";

class DiagnosticMarker extends GutterMarker {
  constructor(readonly message: string) {
    super();
  }

  eq(other: DiagnosticMarker): boolean {
    return this.message === other.message;
  }

  toDOM(): HTMLElement {
    const marker = document.createElement("div");
    marker.className = "cm-lint-marker cm-lint-marker-error";
    marker.title = this.message;
    return marker;
  }
}

function markers(state: EditorState): RangeSet<DiagnosticMarker> {
  const lines = new Map<number, string[]>();
  forEachDiagnostic(state, (diagnostic, from) => {
    const line = state.doc.lineAt(from).from;
    const messages = lines.get(line) ?? [];
    messages.push(diagnostic.message);
    lines.set(line, messages);
  });
  return RangeSet.of(
    [...lines].map(([line, messages]) => new DiagnosticMarker(messages.join("\n")).range(line)),
    true,
  );
}

const diagnosticMarkers = StateField.define({
  create: markers,
  update: (_, transaction) => markers(transaction.state),
});

export const diagnosticGutter = [
  diagnosticMarkers,
  gutter({
    class: "cm-gutter-lint",
    markers: (view) => view.state.field(diagnosticMarkers),
    widgetMarker: (view, _widget, block) => {
      const messages: string[] = [];
      view.state.field(diagnosticMarkers).between(block.from, block.to, (from, _to, marker) => {
        if (from > block.from && from < block.to) messages.push(marker.message);
      });
      return messages.length ? new DiagnosticMarker(messages.join("\n")) : null;
    },
  }),
];
