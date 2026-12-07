import type { ReactNode } from "react";
import { Button, FormError, Modal } from "./ui";
import { Icon } from "./Icon";
import { errorMessage } from "../api/client";

/** Destructive-action confirmation shared by list pages. */
export function DeleteModal({
  open,
  title,
  description,
  confirmLabel,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  busy: boolean;
  error: unknown;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="danger" loading={busy} onClick={onConfirm} icon={<Icon name="trash" size={14} />}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="agent-created">
        <p>{description}</p>
        {error !== null && (
          <FormError>
            <strong>Delete failed</strong>
            <p>{errorMessage(error)}</p>
          </FormError>
        )}
      </div>
    </Modal>
  );
}
