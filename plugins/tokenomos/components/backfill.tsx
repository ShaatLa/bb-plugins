import { experimental_useRpcQuery as useQuery } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../contract";
import { fmtInt } from "./format";
import { useT } from "./i18n";
import type { BackfillOutput } from "./types";

/** True while the history import is still running, so money figures are incomplete; `usage` invalidation refreshes it. */
export function useBackfilling(): BackfillOutput | undefined {
  const { data } = useQuery({ contract: rpcContract, method: "backfill", input: {} });
  return data && !data.done ? data : undefined;
}

export function BackfillBanner({ backfill }: { backfill: BackfillOutput | undefined }) {
  const t = useT();
  if (!backfill) return null;
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {t("backfill.banner", { n: backfill.totalThreads, processed: fmtInt(backfill.processedThreads, t), total: fmtInt(backfill.totalThreads, t) })}
    </p>
  );
}
