import { useEffect, useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import { SettingsPage } from "@/components/settings-page";
import {
  type TranslationSettings,
  WORKSPACE_LANGUAGES,
  localeName,
  fetchTranslationSettings,
  saveTranslationSettings,
} from "@/lib/settings";
import { Label } from "@/components/ui/label";
import { PopoverSelect } from "@/components/ui/menu";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toaster";
import { cn } from "@/lib/utils";

// Input-mirroring trigger for PopoverSelect in settings forms (matches ui/input.tsx).
const SELECT_TRIGGER =
  "my-0 h-9 w-full justify-between rounded-md border border-input bg-background px-3 py-1 text-sm font-normal shadow-sm hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed";

// Language detection and the analytics breakdown run regardless of the switches.
export function SettingsTranslationPage() {
  const [settings, setSettings] = useState<TranslationSettings | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);

  async function load() {
    setLoadError(false);
    try {
      setSettings(await fetchTranslationSettings());
    } catch {
      setLoadError(true);
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function save(next: TranslationSettings) {
    setSaving(true);
    const prev = settings;
    setSettings(next); // optimistic
    try {
      const saved = await saveTranslationSettings({
        workspaceLocale: next.workspaceLocale,
        teamLocales: next.teamLocales,
        translateInbound: next.translateInbound,
        translateOutbound: next.translateOutbound,
      });
      setSettings(saved);
      toast.success("Translation settings saved.");
    } catch {
      setSettings(prev); // roll back
      toast.error("Couldn't save translation settings.");
    } finally {
      setSaving(false);
    }
  }

  const status = loadError ? "error" : !settings ? "loading" : "ready";
  const teamOptions = WORKSPACE_LANGUAGES.filter((l) => l.value !== settings?.workspaceLocale);

  return (
    <SettingsPage
      active="translation"
      title="Translation"
      description="Detect each customer's language and translate conversations for your team."
      status={status}
      onRetry={() => void load()}
      errorTitle="Couldn't load translation settings"
    >
      {settings && (
        <div className="max-w-2xl px-6 pb-10 pt-4">
          <div className="space-y-5 rounded-xl border bg-card p-6 shadow-sm">
            {/* Workspace language — the label wraps the trigger so clicking it opens the menu */}
            <div className="space-y-1.5">
              <Label className="flex flex-col gap-1.5">
                <span>Workspace language</span>
                <PopoverSelect
                  value={settings.workspaceLocale}
                  align="start"
                  disabled={saving}
                  options={WORKSPACE_LANGUAGES.map((l) => ({ value: l.value, label: l.label }))}
                  onChange={(v) => {
                    if (v !== null) void save({ ...settings, workspaceLocale: v, teamLocales: settings.teamLocales.filter((l) => l !== v) });
                  }}
                  buttonClassName={SELECT_TRIGGER}
                />
              </Label>
              <p className="text-xs text-muted-foreground">
                The language your team works in, and the one customer messages are translated into.
              </p>
            </div>

            {/* Other languages the team reads */}
            <div className="space-y-1.5">
              <p id="team-locales" className="text-sm font-medium leading-none text-foreground">Languages your team also reads</p>
              <div role="group" aria-labelledby="team-locales" className="flex flex-wrap gap-1.5 pt-1">
                {teamOptions.map((l) => {
                  const on = settings.teamLocales.includes(l.value);
                  return (
                    <button
                      key={l.value}
                      type="button"
                      aria-pressed={on}
                      disabled={saving}
                      onClick={() => void save({ ...settings, teamLocales: toggleLocale(settings.teamLocales, l.value) })}
                      className={cn(
                        "rounded-full border px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50",
                        on ? "border-primary bg-primary/5 text-signal-text" : "border-border text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {l.label}
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                Messages in these languages are never translated, and replies to customers who write in them go out as
                written.
              </p>
            </div>

            <TranslationSwitch
              title="Translate customer messages for the team"
              checked={settings.translateInbound}
              disabled={saving}
              onChange={() => void save({ ...settings, translateInbound: !settings.translateInbound })}
            >
              Messages in a language your team doesn't read are shown in {localeName(settings.workspaceLocale)}, with
              the original one click away.
            </TranslationSwitch>

            <TranslationSwitch
              title="Translate replies into the customer's language"
              checked={settings.translateOutbound}
              disabled={saving}
              onChange={() => void save({ ...settings, translateOutbound: !settings.translateOutbound })}
            >
              When a customer writes in a language your team doesn't read, your team's replies are sent in it. Each
              reply can still be sent as written. The AI agent replies in the customer's language either way.
            </TranslationSwitch>

            <div className="flex items-start gap-2 rounded-lg border border-dashed p-4 text-xs text-muted-foreground">
              <Info className="mt-0.5 size-4 shrink-0 text-signal-text" />
              <p>
                The Translation model from{" "}
                <span className="font-medium text-foreground">AI &amp; Model</span> does the translating. On the
                built-in assistant (no provider key), detection and the language breakdown still
                work, but messages are shown in their original language - nothing is ever
                mistranslated.
              </p>
            </div>
          </div>
        </div>
      )}
    </SettingsPage>
  );
}

function toggleLocale(locales: string[], code: string): string[] {
  return locales.includes(code) ? locales.filter((l) => l !== code) : [...locales, code];
}

function TranslationSwitch({
  title,
  checked,
  disabled,
  onChange,
  children,
}: {
  title: string;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{children}</p>
      </div>
      <Switch className="mt-0.5" checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}
