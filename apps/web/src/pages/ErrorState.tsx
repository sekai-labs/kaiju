import { errorMessage } from "../api/client";
import { Button, ErrorNotice } from "../components/ui";
import { Icon } from "../components/Icon";

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="error-state">
      <ErrorNotice title="Could not load data" error={new Error(errorMessage(error))} />
      {onRetry && (
        <Button variant="default" icon={<Icon name="refresh" size={14} />} onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}
