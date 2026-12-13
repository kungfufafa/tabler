import { EmptyState } from "@/components/EmptyState";
import { JsonDocumentEditor } from "@/features/documents/JsonDocumentEditor";
import { EXTENDED_JSON, type DocumentFields } from "@/features/documents/formats";
import type { InspectorSlotProps } from "../types";

/** `_id` addresses the document: the backend edits by it and never changes it. */
const READ_ONLY_FIELDS = ["_id"];

/** Stage writes top-level fields using MongoDB's field-name syntax. */
function validateFields(changes: DocumentFields): string | undefined {
  const invalid = Object.keys(changes).find(
    (name) =>
      name.length === 0 || name.includes(".") || name.startsWith("$") || name.includes("\0"),
  );
  if (invalid === undefined) return undefined;
  return `Cannot stage field ${JSON.stringify(invalid)}. Field names must be nonempty, contain neither "." nor a NUL character, and start with a character other than "$".`;
}

/**
 * The selected document as relaxed Extended JSON (`JsonDocumentEditor`): its changed fields are
 * staged as one change of the row, a removed field as missing (the backend `$unset`s it), and
 * `_id` stays as it is. Without `onStage` (a view, a system collection) it is read-only.
 */
export function MongoInspector({ row, onStage }: InspectorSlotProps) {
  if (!row)
    return (
      <div className="h-full" data-testid="mongo-no-document">
        <EmptyState title="No document selected" description="Select a document to see it whole." />
      </div>
    );
  return (
    <JsonDocumentEditor
      className="p-2"
      document={row as DocumentFields}
      formats={[EXTENDED_JSON]}
      readOnlyFields={READ_ONLY_FIELDS}
      validateChanges={validateFields}
      canRemoveFields
      readOnly={!onStage}
      label="Document"
      saveLabel="Stage"
      onSave={onStage}
    />
  );
}
