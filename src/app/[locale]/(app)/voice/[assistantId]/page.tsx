export const dynamic = "force-dynamic";

import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { requirePermission } from "@/server/auth/guard";
import { tenantDb } from "@/server/db/tenant";
import { getEntitlements } from "@/server/services/billing/entitlements";
import { getVoiceAccess } from "@/server/services/voice-access";
import { AssistantForm } from "@/components/voice/assistant-form";
import { formatCount, PLAN_NAMES } from "@/components/billing/plan-display";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Link } from "@/i18n/routing";
import type { VoiceAssistantInput } from "@/lib/validators/voice";

export default async function AssistantPage({
  params,
}: {
  params: Promise<{ assistantId: string }>;
}) {
  const { assistantId } = await params;
  const ctx = await requirePermission("voice:configure");
  // An organization that never had voice gets no configuration UI at all.
  const access = await getVoiceAccess(ctx.orgId);
  if (!access.visible) notFound();

  if (assistantId === "new") {
    // Detect the entitlement *before* the customer fills out the whole
    // form -- upsertAssistant() still independently enforces this at write
    // time (never removed, never weakened), but a FREE-plan org shouldn't
    // discover Voice AI is unavailable only after completing the form.
    const [ent, count] = await Promise.all([
      getEntitlements(ctx.orgId),
      tenantDb(ctx.orgId).voiceAssistant.count(),
    ]);
    if (count >= ent.voiceAssistants) {
      const t = await getTranslations("voice.entitlementBlocked");
      const plan = PLAN_NAMES[ent.plan];
      // A plan without assistants needs an upgrade; a plan at its limit
      // already includes Voice AI and has used every assistant it allows.
      const atLimit = ent.voiceAssistants > 0;
      return (
        <Card className="mx-auto max-w-md">
          <CardContent className="space-y-3 py-8 text-center">
            <h1 className="text-lg font-semibold">{atLimit ? t("limitTitle") : t("title")}</h1>
            <p className="text-sm text-muted-foreground">
              {atLimit
                ? t("limitDescription", {
                    plan,
                    limit: ent.voiceAssistants,
                    limitText: formatCount(await getLocale(), ent.voiceAssistants),
                  })
                : t("description", { plan })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("currentPlan")}: <span className="font-medium">{plan}</span>
            </p>
            <Button asChild>
              <Link href="/settings/billing">{t("upgradeButton")}</Link>
            </Button>
          </CardContent>
        </Card>
      );
    }
    return <AssistantForm />;
  }

  const assistant = await tenantDb(ctx.orgId).voiceAssistant.findFirst({
    where: { id: assistantId },
  });
  if (!assistant) notFound();

  const initial: VoiceAssistantInput & {
    id: string;
    isActive: boolean;
    phoneNumber: string | null;
    vapiLinked: boolean;
  } = {
    id: assistant.id,
    isActive: assistant.isActive,
    phoneNumber: assistant.phoneNumber,
    vapiLinked: Boolean(assistant.vapiAssistantId),
    name: assistant.name,
    language: assistant.language,
    voiceProvider: assistant.voiceProvider as "azure" | "elevenlabs",
    voiceId: assistant.voiceId ?? "",
    firstMessage: assistant.firstMessage,
    systemPrompt: assistant.systemPrompt,
    enabledTools: (assistant.enabledTools as VoiceAssistantInput["enabledTools"]) ?? [],
    useKnowledgeBase: assistant.useKnowledgeBase,
    transferNumber: assistant.transferNumber ?? "",
  };

  return <AssistantForm initial={initial} voiceEntitled={access.entitled} />;
}
