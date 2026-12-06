import { useState } from "react";
import { Button } from "./ui";
import { Icon } from "./Icon";

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  return (
    <Button size="sm" variant="ghost" icon={<Icon name={copied ? "check" : "code"} size={13} />} onClick={copy}>
      {copied ? "Copied" : label}
    </Button>
  );
}
