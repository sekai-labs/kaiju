import type { AuthProfileDto } from "../../../shared/api/types";
import { classNames } from "../../../shared/lib/format";
import { Button, Input, Select } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";

function optionLabel(profile: AuthProfileDto): string {
  if (profile.ownerType === "plan") return `${profile.name} (plan local)`;
  if (profile.ownerType === "environment") {
    return profile.shareGlobally ? `${profile.name} (environment, shared)` : `${profile.name} (environment)`;
  }
  return profile.name;
}

/**
 * Chooses an auth profile by name from the complete visible set for the current
 * plan/environment. When the profile list cannot be loaded the control falls
 * back to free text so authors are never blocked from editing.
 */
export function AuthProfilePicker({
  value,
  profiles,
  unavailable = false,
  onChange,
  ariaLabel,
  placeholder = "auth profile (inherit)",
  className,
  id,
  onCreateLocal,
  createLocalLabel = "New plan-local profile",
}: {
  value: string | undefined;
  profiles: AuthProfileDto[];
  unavailable?: boolean;
  onChange: (value: string | undefined) => void;
  ariaLabel: string;
  placeholder?: string;
  className?: string;
  id?: string;
  /** Shown only when the caller can persist a profile scoped to the current plan. */
  onCreateLocal?: () => void;
  createLocalLabel?: string;
}) {
  if (unavailable) {
    return (
      <Input
        id={id}
        aria-label={ariaLabel}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value || undefined)}
        placeholder="auth profile name"
        className={classNames("mono w-full", className)}
      />
    );
  }

  return (
    <div className={classNames("flex items-center gap-2", className)}>
      <Select
        id={id}
        aria-label={ariaLabel}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value || undefined)}
        className="min-w-0 flex-1"
      >
        <option value="">{placeholder}</option>
        {profiles.map((profile) => (
          <option key={profile.id} value={profile.name}>{optionLabel(profile)}</option>
        ))}
        {value && !profiles.some((profile) => profile.name === value) && (
          <option value={value}>{value} (unavailable)</option>
        )}
      </Select>
      {onCreateLocal && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          icon={<Icon name="plus" size={13} />}
          onClick={onCreateLocal}
          className="shrink-0"
        >
          {createLocalLabel}
        </Button>
      )}
    </div>
  );
}
