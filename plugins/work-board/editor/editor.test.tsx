// @vitest-environment jsdom
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { toast } from "sonner";
import { POINTER_COARSE_QUERY } from "@/components/ui/hooks/use-pointer-coarse";
import {
  createEditorExtensions,
  type MentionSuggestionHandle,
} from "./extensions.js";
import { TasksEditor } from "./tasks-editor.js";

afterEach(cleanup);

function mockPointerCoarse(matches: boolean): () => void {
  const original = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === POINTER_COARSE_QUERY ? matches : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
  return () => {
    window.matchMedia = original;
  };
}

function getEditorSurface(container: HTMLElement): HTMLElement {
  const surface = container.querySelector('[contenteditable]');
  if (!(surface instanceof HTMLElement)) {
    throw new Error("Expected TipTap surface");
  }
  return surface;
}

function roundTrip(markdown: string): string {
  const editor = new Editor({
    extensions: createEditorExtensions(),
    content: markdown,
  });
  try {
    return editor.storage.markdown.getMarkdown() as string;
  } finally {
    editor.destroy();
  }
}

describe("markdown round-trip", () => {
  const cases: Array<[string, string]> = [
    ["paragraphs", "First paragraph.\n\nSecond paragraph."],
    ["headings", "# Title\n\n## Section\n\n### Subsection"],
    ["marks", "Some **bold**, *italic*, ~~struck~~, and `inline code` text."],
    ["bullet list", "- one\n- two\n- three"],
    ["ordered list", "1. first\n2. second"],
    ["nested bullets", "- parent\n  - child"],
    ["task list", "- [ ] open task\n- [x] done task"],
    ["code block", "```ts\nconst answer = 42;\n```"],
    ["blockquote", "> quoted wisdom"],
    ["link", "Read the [bb guide](https://example.com/guide)."],
    ["image", "![diagram](https://example.com/diagram.png)"],
    ["mention", "Blocked on [TSK-42](bbtask://TSK-42) for review."],
    [
      "thread mention",
      "Discussed in [Fix login flow](bbthread://thr_example) yesterday.",
    ],
    [
      "mixed document",
      "## Plan\n\nShip the **editor** with `tiptap`.\n\n- [x] parse\n- [ ] serialize\n\n> Notes on [TSK-7](bbtask://TSK-7)\n\n```\nplain code\n```",
    ],
  ];
  it.each(cases)("preserves %s", (_name, markdown) => {
    expect(roundTrip(markdown)).toBe(markdown);
  });

  it("preserves table rows and cells", () => {
    const markdown =
      "| Item | Owner |\n| --- | --- |\n| Parser | Ada |\n| Styles | Lin |";

    expect(roundTrip(markdown).trimEnd()).toBe(markdown);
  });

  it.each([
    ["plain text", "left \\| right"],
    ["inline code", "`left\\|right`"],
  ])("preserves a pipe inside table-cell %s", (_name, cell) => {
    const markdown = `| Value |\n| --- |\n| ${cell} |`;

    expect(roundTrip(markdown).trimEnd()).toBe(markdown);
  });

  it("preserves a pipe inside a table-cell link destination", () => {
    const markdown =
      "| Value |\n| --- |\n| [destination](https://example.com/a\\|b) |";

    expect(roundTrip(markdown).trimEnd()).toBe(
      "| Value |\n| --- |\n| [destination](https://example.com/a%7Cb) |",
    );
  });

  it("preserves atom-only cells when another block is edited", async () => {
    const value = [
      "| Image | Task | Thread |",
      "| --- | --- | --- |",
      "| ![diagram](https://example.com/diagram.png) | [TSK-42](bbtask://TSK-42) | [Fix login](bbthread://thr_test) |",
      "",
      "Edit here",
    ].join("\n");
    const onChange = vi.fn();
    let editor: Editor | null = null;
    render(
      <TasksEditor
        value={value}
        onChange={onChange}
        onEditorReady={(ready) => (editor = ready)}
      />,
    );

    editor!.chain().focus("end").insertContent(" elsewhere").run();

    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith(`${value} elsewhere`),
    );
  });

  it("renders table headers and cells", () => {
    const screen = render(
      <TasksEditor
        value={"| Item | Owner |\n| --- | --- |\n| Parser | Ada |"}
        onChange={() => undefined}
        readOnly
      />,
    );

    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getAllByRole("columnheader")).toHaveLength(2);
    expect(screen.getAllByRole("cell")).toHaveLength(2);
  });
});

describe("mention extension", () => {
  it("parses a bbtask link into a pill node and serializes it back", () => {
    const editor = new Editor({
      extensions: createEditorExtensions(),
      content: "Ping [TSK-42](bbtask://TSK-42) today.",
    });
    const findMentions = () => {
      const found: Array<Record<string, unknown>> = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "taskMention")
          found.push(node.attrs as Record<string, unknown>);
      });
      return found;
    };
    try {
      expect(findMentions()).toEqual([{ key: "TSK-42", label: "TSK-42" }]);
      const pill = editor.view.dom.querySelector(
        '[data-task-mention="TSK-42"]',
      );
      expect(pill).toBeTruthy();
      expect(pill?.textContent).toBe("TSK-42");
      editor.commands.setContent("[docs](https://example.com)");
      expect(findMentions()).toEqual([]);
      expect(editor.storage.markdown.getMarkdown()).toBe(
        "[docs](https://example.com)",
      );
    } finally {
      editor.destroy();
    }
  });

  it("suggests and inserts mentions from the mentionItems prop", async () => {
    let instance: Editor | null = null;
    const onChange = vi.fn();
    const screen = render(
      <TasksEditor
        value=""
        onChange={onChange}
        mentionItems={(query) =>
          Promise.resolve(
            [
              {
                type: "task" as const,
                id: "1",
                key: "TSK-42",
                title: "Round-trip review",
              },
              {
                type: "task" as const,
                id: "2",
                key: "TSK-7",
                title: "Detail panel",
              },
            ].filter((item) =>
              item.key.toLowerCase().includes(query.toLowerCase()),
            ),
          )
        }
        onEditorReady={(editor) => {
          instance = editor;
        }}
      />,
    );
    expect(instance).not.toBeNull();
    instance!.chain().focus().insertContent("@").run();
    const option = await screen.findByText("Round-trip review");
    fireEvent.click(option.closest("button")!);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith("[TSK-42](bbtask://TSK-42) "),
    );
    expect(
      screen.container.querySelector('[data-task-mention="TSK-42"]'),
    ).toBeTruthy();
  });

  it("stays inert without a mentionItems prop", async () => {
    let instance: Editor | null = null;
    const screen = render(
      <TasksEditor
        value=""
        onChange={() => undefined}
        onEditorReady={(editor) => {
          instance = editor;
        }}
      />,
    );
    instance!.chain().focus().insertContent("@").run();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("offers a Threads section and inserts a thread pill", async () => {
    let instance: Editor | null = null;
    const onChange = vi.fn();
    const screen = render(
      <TasksEditor
        value=""
        onChange={onChange}
        mentionItems={() =>
          Promise.resolve([
            {
              type: "task" as const,
              id: "1",
              key: "TSK-42",
              title: "Round-trip review",
            },
            {
              type: "thread" as const,
              id: "thr_example",
              title: "Fix login flow",
            },
          ])
        }
        onEditorReady={(editor) => {
          instance = editor;
        }}
      />,
    );
    instance!.chain().focus().insertContent("@").run();
    await screen.findByText("Threads");
    expect(screen.getByText("Tasks")).toBeTruthy();
    fireEvent.click(screen.getByText("Fix login flow").closest("button")!);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith(
        "[Fix login flow](bbthread://thr_example) ",
      ),
    );
    expect(
      screen.container.querySelector('[data-thread-mention="thr_example"]'),
    ).toBeTruthy();
  });
});

describe("thread mention extension", () => {
  it("parses a bbthread link into a pill and serializes it back", () => {
    const editor = new Editor({
      extensions: createEditorExtensions(),
      content: "See [Fix login flow](bbthread://thr_example).",
    });
    try {
      const pill = editor.view.dom.querySelector(
        '[data-thread-mention="thr_example"]',
      );
      expect(pill).toBeTruthy();
      expect(pill?.textContent).toBe("Fix login flow");
      expect(pill?.querySelector("svg")).toBeTruthy();
      expect(editor.storage.markdown.getMarkdown()).toBe(
        "See [Fix login flow](bbthread://thr_example).",
      );
    } finally {
      editor.destroy();
    }
  });

  it("opens the thread when a pill is clicked, including read-only", () => {
    const onOpenThread = vi.fn();
    const screen = render(
      <TasksEditor
        value="See [Fix login flow](bbthread://thr_example)."
        onChange={() => undefined}
        readOnly
        variant="comment"
        onOpenThread={onOpenThread}
      />,
    );
    const pill = screen.container.querySelector(
      '[data-thread-mention="thr_example"]',
    );
    fireEvent.click(pill!);
    expect(onOpenThread).toHaveBeenCalledWith("thr_example");
  });
});

describe("TasksEditor component", () => {
  it("renders checklists and reports checkbox toggles as markdown", async () => {
    const onChange = vi.fn();
    const screen = render(
      <TasksEditor value={"- [ ] write tests"} onChange={onChange} />,
    );
    const checkbox = screen.container.querySelector<HTMLInputElement>(
      'ul[data-type="taskList"] input[type="checkbox"]',
    );
    expect(checkbox).toBeTruthy();
    fireEvent.click(checkbox!);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith("- [x] write tests"),
    );
  });

  it("renders read-only without a toolbar or editable surface", () => {
    const screen = render(
      <TasksEditor
        value={"**Done** deal"}
        onChange={() => undefined}
        readOnly
        variant="comment"
      />,
    );
    expect(screen.queryByRole("toolbar")).toBeNull();
    const surface = screen.container.querySelector('[contenteditable="false"]');
    expect(surface).toBeTruthy();
    expect(surface?.querySelector("strong")?.textContent).toBe("Done");
    expect(
      screen.container.querySelector('[data-variant="comment"]'),
    ).toBeTruthy();
  });

  it("renders pasted Markdown as rich content", async () => {
    const markdown = "| Task |\n| --- |\n| [TSK-42](bbtask://TSK-42) |";
    const onChange = vi.fn();
    const screen = render(<TasksEditor value="" onChange={onChange} />);

    fireEvent.paste(getEditorSurface(screen.container), {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === "text/plain" ? markdown : ""),
      },
    });

    await waitFor(() => expect(screen.getByRole("table")).toBeTruthy());
    expect(
      screen.container.querySelector('[data-task-mention="TSK-42"]'),
    ).toBeTruthy();
    expect(onChange.mock.lastCall?.[0]?.trimEnd()).toBe(markdown);
  });

  it("routes pasted and dropped files to onAttachFiles instead of inline upload", () => {
    const onAttachFiles = vi.fn();
    const onUploadImage = vi.fn();
    let editor: Editor | null = null;
    render(
      <TasksEditor
        value=""
        onChange={() => undefined}
        onAttachFiles={onAttachFiles}
        onUploadImage={onUploadImage}
        onEditorReady={(ready) => (editor = ready)}
      />,
    );
    const { handlePaste, handleDrop } = editor!.options.editorProps;
    const file = new File(["png"], "shot.png", { type: "image/png" });

    const pasteEvent = {
      clipboardData: { files: [file] },
    } as unknown as ClipboardEvent;
    expect(
      handlePaste!.call(editor!.view, editor!.view, pasteEvent, null as never),
    ).toBe(true);
    expect(onAttachFiles).toHaveBeenCalledWith([file]);
    expect(onUploadImage).not.toHaveBeenCalled();

    const textPaste = {
      clipboardData: { files: [] },
    } as unknown as ClipboardEvent;
    expect(
      handlePaste!.call(editor!.view, editor!.view, textPaste, null as never),
    ).toBe(false);

    const preventDefault = vi.fn();
    const dropEvent = {
      dataTransfer: { files: [file] },
      preventDefault,
    } as unknown as DragEvent;
    expect(
      handleDrop!.call(
        editor!.view,
        editor!.view,
        dropEvent,
        null as never,
        false,
      ),
    ).toBe(true);
    expect(preventDefault).toHaveBeenCalled();
    expect(onAttachFiles).toHaveBeenCalledTimes(2);
  });

  it("shows a notification when a pasted image upload fails", async () => {
    const onUploadImage = vi.fn().mockRejectedValue(new Error("network down"));
    const toastError = vi.spyOn(toast, "error").mockImplementation(() => "");
    let editor: Editor | null = null;
    render(
      <TasksEditor
        value=""
        onChange={() => undefined}
        onUploadImage={onUploadImage}
        onEditorReady={(ready) => (editor = ready)}
      />,
    );
    const file = new File(["png"], "shot.png", { type: "image/png" });

    editor!.options.editorProps.handlePaste!.call(
      editor!.view,
      editor!.view,
      { clipboardData: { files: [file] } } as unknown as ClipboardEvent,
      null as never,
    );

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Image upload failed: network down"),
    );
  });

  it("does not insert a pasted image after the editor unmounts during upload", async () => {
    let finishUpload!: (result: { url: string; attachmentId: string }) => void;
    const onUploadImage = vi.fn(
      () => new Promise<{ url: string; attachmentId: string }>((resolve) => {
        finishUpload = resolve;
      }),
    );
    let editor: Editor | null = null;
    const screen = render(
      <TasksEditor
        value=""
        onChange={() => undefined}
        onUploadImage={onUploadImage}
        onEditorReady={(ready) => (editor = ready)}
      />,
    );
    const file = new File(["png"], "shot.png", { type: "image/png" });
    editor!.options.editorProps.handlePaste!.call(
      editor!.view,
      editor!.view,
      { clipboardData: { files: [file] } } as unknown as ClipboardEvent,
      null as never,
    );

    screen.unmount();
    finishUpload({ url: "/uploaded.png", attachmentId: "attachment_1" });
    await waitFor(() => expect(editor!.isDestroyed).toBe(true));
  });

  it("replaces the document when the value prop changes externally", async () => {
    const onChange = vi.fn();
    const screen = render(
      <TasksEditor value={"original"} onChange={onChange} />,
    );
    screen.rerender(<TasksEditor value={"replaced"} onChange={onChange} />);
    await screen.findByText("replaced");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("stays editable when the description is only a single image", async () => {
    let editor: Editor | null = null;
    render(
      <TasksEditor
        value={"![shot](https://example.com/a.png)"}
        onChange={() => undefined}
        onEditorReady={(ready) => (editor = ready)}
      />,
    );
    editor!.chain().focus("end").insertContent("caption").run();
    await waitFor(() => {
      const markdown = editor!.storage.markdown.getMarkdown() as string;
      expect(markdown).toContain("![shot](https://example.com/a.png)");
      expect(markdown).toContain("caption");
    });
  });
});

describe("TasksEditor submit-on-Enter", () => {
  function callHandleKeyDown(editor: Editor, event: KeyboardEvent): boolean {
    const { handleKeyDown } = editor.options.editorProps;
    return Boolean(handleKeyDown?.call(editor.view, editor.view, event));
  }

  it("submits on bare Enter when onSubmit is provided", () => {
    const onSubmit = vi.fn();
    let editor: Editor | null = null;
    const screen = render(
      <TasksEditor
        value="Draft"
        onChange={() => undefined}
        onSubmit={onSubmit}
        variant="comment"
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.focus("end");
    const surface = getEditorSurface(screen.container);
    expect(surface.getAttribute("enterkeyhint")).toBe("send");

    expect(
      callHandleKeyDown(
        editor!,
        new KeyboardEvent("keydown", { key: "Enter", cancelable: true }),
      ),
    ).toBe(true);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("inserts a newline on Shift+Enter instead of submitting", () => {
    const onSubmit = vi.fn();
    let editor: Editor | null = null;
    render(
      <TasksEditor
        value="Line"
        onChange={() => undefined}
        onSubmit={onSubmit}
        variant="comment"
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.focus("end");
    expect(
      callHandleKeyDown(
        editor!,
        new KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: true,
          cancelable: true,
        }),
      ),
    ).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("does not submit during IME composition", () => {
    const onSubmit = vi.fn();
    let editor: Editor | null = null;
    render(
      <TasksEditor
        value="候補"
        onChange={() => undefined}
        onSubmit={onSubmit}
        variant="comment"
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.focus("end");
    const composing = new KeyboardEvent("keydown", {
      key: "Enter",
      cancelable: true,
      isComposing: true,
    });
    expect(callHandleKeyDown(editor!, composing)).toBe(false);

    const keyCode229 = new KeyboardEvent("keydown", {
      key: "Enter",
      cancelable: true,
    });
    Object.defineProperty(keyCode229, "keyCode", {
      get: () => 229,
    });
    expect(callHandleKeyDown(editor!, keyCode229)).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("submits on Cmd/Ctrl+Enter even when pointer is coarse", () => {
    const restore = mockPointerCoarse(true);
    try {
      const onSubmit = vi.fn();
      let editor: Editor | null = null;
      const screen = render(
        <TasksEditor
          value="Touch draft"
          onChange={() => undefined}
          onSubmit={onSubmit}
          variant="comment"
          onEditorReady={(ready) => {
            editor = ready;
          }}
        />,
      );
      editor!.commands.focus("end");
      const surface = getEditorSurface(screen.container);
      expect(surface.getAttribute("enterkeyhint")).toBe("enter");

      expect(
        callHandleKeyDown(
          editor!,
          new KeyboardEvent("keydown", { key: "Enter", cancelable: true }),
        ),
      ).toBe(false);
      expect(onSubmit).not.toHaveBeenCalled();

      expect(
        callHandleKeyDown(
          editor!,
          new KeyboardEvent("keydown", {
            key: "Enter",
            metaKey: true,
            cancelable: true,
          }),
        ),
      ).toBe(true);
      expect(onSubmit).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("does not claim Enter when onSubmit is omitted", () => {
    let editor: Editor | null = null;
    render(
      <TasksEditor
        value="Description"
        onChange={() => undefined}
        variant="comment"
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.focus("end");
    expect(
      callHandleKeyDown(
        editor!,
        new KeyboardEvent("keydown", { key: "Enter", cancelable: true }),
      ),
    ).toBe(false);
  });

  it("lets the mention popover own Enter while open", async () => {
    const onSubmit = vi.fn();
    let editor: Editor | null = null;
    const screen = render(
      <TasksEditor
        value=""
        onChange={() => undefined}
        onSubmit={onSubmit}
        variant="comment"
        mentionItems={() =>
          Promise.resolve([
            {
              type: "task" as const,
              id: "1",
              key: "TSK-1",
              title: "Pick me",
            },
          ])
        }
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.chain().focus().insertContent("@").run();
    await screen.findByText("Pick me");
    fireEvent.keyDown(getEditorSurface(screen.container), { key: "Enter" });
    await waitFor(() =>
      expect(
        screen.container.querySelector('[data-task-mention="TSK-1"]'),
      ).toBeTruthy(),
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("description links", () => {
  it("opens web links through onOpenUrl and leaves other clicks to the editor", async () => {
    const onOpenUrl = vi.fn(() => true);
    let editor: Editor | undefined;
    const view = render(
      <TasksEditor
        value="Open http://127.0.0.1:8768/Example%20Pipeline%20builder.dc.html?v=cpedit"
        onChange={() => {}}
        onOpenUrl={onOpenUrl}
        onEditorReady={(ready) => { editor = ready; }}
      />,
    );
    await waitFor(() => expect(editor && view.container.querySelector("a[href]")).toBeTruthy());
    const click = (target: Element, init: MouseEventInit = {}) => {
      const event = new MouseEvent("click", { button: 0, ...init });
      Object.defineProperty(event, "target", { value: target });
      return editor!.view.someProp("handleClick", (handle) => handle(editor!.view, 1, event));
    };
    const anchor = view.container.querySelector("a[href]")!;
    expect(click(anchor)).toBe(true);
    expect(onOpenUrl).toHaveBeenCalledWith("http://127.0.0.1:8768/Example%20Pipeline%20builder.dc.html?v=cpedit");
    expect(click(anchor, { shiftKey: true })).toBeFalsy();
    expect(click(view.container.querySelector("p")!)).toBeFalsy();
    expect(onOpenUrl).toHaveBeenCalledTimes(1);
  });
});

describe("TasksEditor deferChange", () => {
  function setup(extra: Partial<React.ComponentProps<typeof TasksEditor>> = {}) {
    let editor: Editor | undefined;
    const onChange = vi.fn();
    const screen = render(
      <TasksEditor value="" onChange={onChange} deferChange onEditorReady={(e) => { editor = e; }} {...extra} />,
    );
    return { screen, onChange, editor: () => editor! };
  }
  const type = (editor: Editor, text: string) => {
    for (const char of text) editor.commands.insertContent(char);
  };

  it("serializes once per frame and reports the exact final Markdown", async () => {
    const { onChange, editor } = setup();
    const serialize = vi.spyOn(editor().storage.markdown, "getMarkdown");
    type(editor(), "helloWorld");
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(editor().storage.markdown.getMarkdown());
  });

  it("flushes pending text on blur, submit and unmount", async () => {
    const onSubmit = vi.fn();
    const { screen, onChange, editor } = setup({ onSubmit });
    type(editor(), "one");
    editor().view.dom.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    editor().emit("blur", { editor: editor(), event: new FocusEvent("blur"), transaction: editor().state.tr });
    expect(onChange).toHaveBeenLastCalledWith("one");
    type(editor(), "two");
    fireEvent.keyDown(getEditorSurface(screen.container), { key: "Enter", metaKey: true });
    expect(onChange).toHaveBeenLastCalledWith("onetwo");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    type(editor(), "three");
    screen.unmount();
    expect(onChange).toHaveBeenLastCalledWith("onetwothree");
  });

  it("delivers pending text to the handler that owned it when the value is replaced", async () => {
    const first = vi.fn();
    const second = vi.fn();
    let editor: Editor | undefined;
    const screen = render(<TasksEditor value="a" onChange={first} deferChange onEditorReady={(e) => { editor = e; }} />);
    editor!.commands.insertContent("x");
    screen.rerender(<TasksEditor value="b" onChange={second} deferChange />);
    await screen.findByText("b");
    expect(first).toHaveBeenCalledWith(expect.stringContaining("x"));
    expect(second).not.toHaveBeenCalled();
  });
});

// Kept apart from the test so that no variable of the test holds the editor.
function openAndCloseEditor() {
  const mentionHandle: MentionSuggestionHandle = {
    getItems: async () => [],
    onChange: () => {},
    onExit: () => {},
    onKeyDown: () => false,
  };
  const onTaskKeys = () => {};
  const placeholder = () => "Write";
  const editor = new Editor({
    extensions: createEditorExtensions({
      mentionHandle,
      onTaskKeys,
      placeholder,
    }),
    content: "See TSK-1",
  });
  editor.destroy();
  return Object.entries({ editor, mentionHandle, onTaskKeys, placeholder }).map(
    ([name, value]) => [name, new WeakRef<object>(value)] as const,
  );
}

describe("editor memory", () => {
  // The extension templates live as long as the plugin code, so anything they reference stays in the window.
  it("keeps no reference to a closed editor or its handlers", async () => {
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
    const refs = openAndCloseEditor();
    // Short timers of tiptap and ProseMirror hold a destroyed editor until they fire.
    await new Promise((resolve) => setTimeout(resolve, 100));
    collectGarbage();
    expect(
      refs.filter(([, ref]) => ref.deref()).map(([name]) => name),
    ).toEqual([]);
  });
});
