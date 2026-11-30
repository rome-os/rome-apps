import { Alert, AlertDescription, AlertTitle } from "@rome-os/ui/alert";
import { useI18n } from "./i18n.js";

export function ReadApprovalNotice({ approvalId }: { approvalId: string }) {
  const { t } = useI18n();
  return (
    <Alert role="status">
      <AlertTitle>{t("waitingForApproval")}</AlertTitle>
      <AlertDescription>
        <p>{t("readApprovalResult")}</p>
        <code className="break-all">{approvalId}</code>{" "}
        <a href="/message" className="underline">
          {t("reviewInConcierge")}
        </a>
      </AlertDescription>
    </Alert>
  );
}
