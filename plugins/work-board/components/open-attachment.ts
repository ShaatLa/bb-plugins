import { createContext, useContext } from "react";
import { experimental_saveFile, useBbNavigate, type ExperimentalLiveFileTarget } from "@get-bb/plugin-sdk/app";
import { attachmentDownloadUrl } from "../shared/attachments.js";
import { useTasksRpc } from "../shell/data.js";

/** A view outside bb's surfaces (a hosted board) has no preview of its own and asks its host; true when the host took
    the file. */
export const HostFilePreview = createContext<((target: ExperimentalLiveFileTarget) => boolean) | null>(null);

/** Opens an attachment from a click: a text file goes to bb's preview in the right panel; every other file, and any
    file where there is no panel, downloads. A picture linked from another comment opens in its own window. */
export function useOpenAttachmentFile() {
  const rpc = useTasksRpc();
  const navigate = useBbNavigate();
  const openInHost = useContext(HostFilePreview);
  return async (attachmentId: string) => {
    const url = attachmentDownloadUrl(attachmentId);
    const file = await rpc.call("previewAttachment", { attachmentId }).catch(() => null);
    const target: ExperimentalLiveFileTarget | null = file?.target ? { kind: "host", ...file.target } : null;
    if (target && (openInHost?.(target) || navigate.experimental_openFilePreview({ target, location: null }))) return;
    if (file && !file.isImage) void experimental_saveFile({ url, fileName: file.fileName });
    else window.open(url, "_blank", "noopener");
  };
}
