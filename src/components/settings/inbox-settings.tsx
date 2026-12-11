"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Clock, Eraser, Loader2, Timer } from "lucide-react";
import { useTranslations } from "next-intl";

import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { parseReplyTarget } from "@/lib/settings/reply-target";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { SettingsPanelHead } from "./settings-panel-head";

/** Counts the purge endpoint reports for a dry run or a real purge. */
interface PurgeCounts {
  conversations: number;
  messages: number;
  files: number;
  skippedActive: number;
}

/** Whole days from 7 to 3650, or null. Matches the DB check constraint. */
function parseRetentionDays(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= 7 && n <= 3650 ? n : null;
}

export function InboxSettings() {
  const { accountId, canEditSettings, profileLoading } = useAuth();
  const t = useTranslations("Settings.inbox");
  const [saved, setSaved] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [retentionSaved, setRetentionSaved] = useState<number | null>(null);
  const [retentionDraft, setRetentionDraft] = useState("");
  const [retentionSaving, setRetentionSaving] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    createClient()
      .from("accounts")
      .select("reply_target_minutes, chat_retention_days")
      .eq("id", accountId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error || !data) {
          toast.error(t("loadFailed"));
          return;
        }
        setSaved(data.reply_target_minutes);
        setDraft(String(data.reply_target_minutes));
        setRetentionSaved(data.chat_retention_days);
        setRetentionDraft(String(data.chat_retention_days));
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, t]);

  const parsed = parseReplyTarget(draft);
  const dirty = parsed !== null && parsed !== saved;

  async function handleSave() {
    if (!accountId || parsed === null || !dirty) return;
    setSaving(true);
    const { error } = await createClient()
      .from("accounts")
      .update({ reply_target_minutes: parsed })
      .eq("id", accountId);
    setSaving(false);
    if (error) {
      toast.error(t("saveFailed"));
      return;
    }
    setSaved(parsed);
    toast.success(t("saveSuccess"));
  }

  const disabled = !canEditSettings || profileLoading || saved === null;

  const retentionParsed = parseRetentionDays(retentionDraft);
  const retentionDirty =
    retentionParsed !== null && retentionParsed !== retentionSaved;
  const retentionDisabled =
    !canEditSettings || profileLoading || retentionSaved === null;

  async function handleRetentionSave() {
    if (!accountId || retentionParsed === null || !retentionDirty) return;
    setRetentionSaving(true);
    const { error } = await createClient()
      .from("accounts")
      .update({ chat_retention_days: retentionParsed })
      .eq("id", accountId);
    setRetentionSaving(false);
    if (error) {
      toast.error(t("chatRetentionSaveFailed"));
      return;
    }
    setRetentionSaved(retentionParsed);
    toast.success(t("chatRetentionSaved"));
  }

  /**
   * Clear every chat in the account, contacts kept. Runs a dry run first so
   * the confirm shows the real counts. Admin only: the API enforces it too.
   */
  async function handleClearAll() {
    if (!canEditSettings || clearingAll) return;
    setClearingAll(true);
    try {
      const previewRes = await fetch("/api/inbox/chats/purge?scope=account");
      const preview = (await previewRes.json().catch(() => null)) as PurgeCounts | null;
      if (!previewRes.ok || !preview) throw new Error(`HTTP ${previewRes.status}`);

      if (preview.conversations === 0) {
        toast(t("clearAllChatsNone"));
        return;
      }
      const confirmed = window.confirm(
        t("clearAllChatsConfirm", {
          conversations: preview.conversations,
          messages: preview.messages,
          files: preview.files,
        }),
      );
      if (!confirmed) return;

      const res = await fetch("/api/inbox/chats/purge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "account" }),
      });
      const done = (await res.json().catch(() => null)) as PurgeCounts | null;
      if (!res.ok || !done) throw new Error(`HTTP ${res.status}`);

      toast.success(t("clearAllChatsDone", { conversations: done.conversations }));
      if (done.skippedActive > 0) {
        toast(t("clearAllChatsKept", { kept: done.skippedActive }));
      }
    } catch (err) {
      console.error("Failed to clear all chats:", err);
      toast.error(t("clearAllChatsFailed"));
    } finally {
      setClearingAll(false);
    }
  }

  return (
    <section className="max-w-2xl animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={t("title")} description={t("description")} />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-foreground">
            <Timer className="size-4 text-primary" />
            {t("replyTarget")}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {t("replyTargetDesc")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2 sm:max-w-xs">
            <Label htmlFor="reply-target" className="text-muted-foreground">
              {t("minutesLabel")}
            </Label>
            <Input
              id="reply-target"
              type="number"
              inputMode="numeric"
              min={1}
              max={1440}
              step={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={disabled}
              aria-invalid={draft !== "" && parsed === null}
              aria-describedby="reply-target-hint"
            />
            <p id="reply-target-hint" className="text-xs text-muted-foreground">
              {draft !== "" && parsed === null
                ? t("invalid")
                : canEditSettings
                  ? t("hint")
                  : t("adminOnlyHint")}
            </p>
          </div>

          {canEditSettings && (
            <Button onClick={handleSave} disabled={saving || !dirty}>
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("saving")}
                </>
              ) : (
                t("save")
              )}
            </Button>
          )}
        </CardContent>
      </Card>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-foreground">
            <Clock className="size-4 text-primary" />
            {t("chatRetention")}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {t("chatRetentionDesc")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2 sm:max-w-xs">
            <Label htmlFor="chat-retention" className="text-muted-foreground">
              {t("chatRetentionLabel")}
            </Label>
            <Input
              id="chat-retention"
              type="number"
              inputMode="numeric"
              min={7}
              max={3650}
              step={1}
              value={retentionDraft}
              onChange={(e) => setRetentionDraft(e.target.value)}
              disabled={retentionDisabled}
              aria-invalid={retentionDraft !== "" && retentionParsed === null}
              aria-describedby="chat-retention-hint"
            />
            <p id="chat-retention-hint" className="text-xs text-muted-foreground">
              {retentionDraft !== "" && retentionParsed === null
                ? t("chatRetentionInvalid")
                : canEditSettings
                  ? t("chatRetentionHint")
                  : t("chatRetentionAdminHint")}
            </p>
          </div>

          {canEditSettings && (
            <Button
              onClick={handleRetentionSave}
              disabled={retentionSaving || !retentionDirty}
            >
              {retentionSaving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("saving")}
                </>
              ) : (
                t("save")
              )}
            </Button>
          )}
        </CardContent>
      </Card>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-foreground">
            <Eraser className="size-4 text-destructive" />
            {t("clearAllChats")}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {t("clearAllChatsDesc")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {canEditSettings && (
            <Button
              variant="destructive"
              onClick={handleClearAll}
              disabled={clearingAll || profileLoading}
            >
              {clearingAll ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("saving")}
                </>
              ) : (
                t("clearAllChats")
              )}
            </Button>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
