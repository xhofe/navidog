import { t } from "nsh/i18n";
import { ConfirmDialog } from "../../../components";
import {
  cancelPendingTabClose,
  confirmPendingTabClose,
  pendingTabClose,
  tabsById,
} from "../../../stores/workspace";

/** Asks before a close throws away unsaved edits in one or more tabs. */
export function UnsavedTabCloseDialog() {
  const pending = () => pendingTabClose();
  const singleTitle = () => {
    const p = pending();
    const ids = p?.ids;
    if (!ids || ids.length !== 1) return undefined;
    return p?.titles?.[ids[0]] ?? tabsById()[ids[0]]?.title;
  };

  return (
    <ConfirmDialog
      open={pending() !== null}
      testID="unsaved-tab-close"
      title={
        singleTitle()
          ? t("shell.discard_unsaved_one_title", { title: singleTitle() ?? "" })
          : t("shell.discard_unsaved_title")
      }
      body={
        singleTitle()
          ? t("shell.discard_unsaved_one_body")
          : t("shell.discard_unsaved_many_body", { count: pending()?.ids.length ?? 0 })
      }
      confirmLabel={t("shell.discard_tab_changes")}
      cancelLabel={t("common.cancel")}
      destructive
      onClose={cancelPendingTabClose}
      onConfirm={confirmPendingTabClose}
    />
  );
}
