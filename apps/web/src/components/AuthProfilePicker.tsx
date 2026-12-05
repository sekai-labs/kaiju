import type { AuthProfileDto } from "../api/types";
import { classNames } from "../lib/format";
import { Input, Select } from "./ui";

/**
 * Chooses an auth profile by name. When the profile list cannot be loaded the
 * control falls back to free text so authors are never blocked from editing.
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
}: {
  value: string | undefined;
  profiles: AuthProfileDto[];
  unavailable?: boolean;
  onChange: (value: string | undefined) => void;
  ariaLabel: string;
  placeholder?: string;
  className?: string;
  id?: string;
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
    <Select
      id={id}
      aria-label={ariaLabel}
      value={value ?? ""}
      onChange={(event) => onChange(event.target.value || undefined)}
      className={classNames("w-full", className)}
    >
      <option value="">{placeholder}</option>
      {profiles.map((profile) => (
        <option key={profile.id} value={profile.name}>{profile.name}</option>
      ))}
      {value && !profiles.some((profile) => profile.name === value) && (
        <option value={value}>{value}</option>
      )}
    </Select>
  );
}
