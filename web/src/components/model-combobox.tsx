import { useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Popover } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface ModelGroup {
  /** Passed back with a model picked from the group, such as a provider id. */
  id: string;
  /** A heading above the group's models. */
  label?: string;
  models: string[];
}

/**
 * A free-text model input with a filtered menu of known model ids.
 * Typing an id that the menu doesn't list stays allowed, for self-hosted and custom models.
 */
export function ModelCombobox({
  id,
  value,
  onChange,
  groups,
  selectedGroup,
  placeholder,
  className,
}: {
  id?: string;
  value: string;
  /** `group` is the id of the picked model's group, and null when the model is typed. */
  onChange: (value: string, group: string | null) => void;
  groups: ModelGroup[];
  /** Marks the current model only in this group, when given. */
  selectedGroup?: string | null;
  placeholder?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const current = value.trim();
  const hasModels = groups.some((g) => g.models.length > 0);
  // An exact match shows the whole menu, so a picked model can be swapped for another.
  const exact = groups.some((g) => g.models.includes(current));
  const q = exact ? "" : current.toLowerCase();
  const filtered = groups
    .map((g) => ({ ...g, models: g.models.filter((m) => m.toLowerCase().includes(q)) }))
    .filter((g) => g.models.length > 0);
  const showList = open && filtered.length > 0;
  return (
    <Popover
      open={showList}
      onOpenChange={setOpen}
      align="start"
      triggerClassName={cn("w-full", className)}
      trigger={
        <div className="relative w-full">
          <Input
            id={id}
            value={value}
            onChange={(e) => {
              onChange(e.target.value, null);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            className="pr-8 font-mono text-sm"
          />
          {hasModels && (
            <button
              type="button"
              tabIndex={-1}
              onClick={() => setOpen((o) => !o)}
              aria-label="Browse models"
              className="absolute inset-y-0 right-0 grid w-8 place-items-center text-muted-foreground hover:text-foreground"
            >
              <ChevronsUpDown className="size-4" />
            </button>
          )}
        </div>
      }
    >
      <div className="max-h-64 overflow-y-auto p-1" role="listbox">
        {filtered.map((g) => (
          <div key={g.id} role="group" aria-label={g.label}>
            {g.label && <div className="truncate px-2 pb-1 pt-2 text-micro font-medium text-muted-foreground">{g.label}</div>}
            {g.models.map((m) => {
              const on = m === current && (selectedGroup === undefined || selectedGroup === g.id);
              return (
                <button
                  key={m}
                  type="button"
                  role="option"
                  aria-selected={on}
                  onClick={() => {
                    onChange(m, g.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs transition-colors hover:bg-accent hover:text-accent-foreground",
                    on && "bg-accent/60",
                  )}
                >
                  <Check className={cn("size-3.5 shrink-0", on ? "text-signal-text opacity-100" : "opacity-0")} />
                  <span className="truncate">{m}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </Popover>
  );
}
