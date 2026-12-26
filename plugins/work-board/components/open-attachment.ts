import { experimental_saveFile, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { attachmentDownloadUrl } from "../shared/attachments.js";
import { useTasksRpc } from "../shell/data.js";

/** Opens an attachment from a click: a text file goes to bb's preview in the right panel; every other file, and any
    file where there is no panel, downloads. A picture linked from another comment opens in its own window. */
export function useOpenAttachmentFile() {
  const rpc = useTasksRpc();
  const navigate = useBbNavigate();
  return async (attachmentId: string) => {
    const url = attachmentDownloadUrl(attachmentId);
    const file = await rpc.call("previewAttachment", { attachmentId }).catch(() => null);
    if (file?.target && navigate.experimental_openFilePreview({ target: { kind: "host", ...file.target }, location: null })) return;
    if (file && !file.isImage) void experimental_saveFile({ url, fileName: file.fileName });
    else window.open(url, "_blank", "noopener");
  };
}
