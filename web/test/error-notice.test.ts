import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ErrorNotice } from "../components/ErrorNotice";
import { applyEvent, initialConsoleState } from "../lib/turn-reducer";
import { errorEvent, started } from "./factories";

describe("turn_limit", () => {
  it("is shown as a too-long turn with no Retry button", () => {
    const state = [started(), errorEvent({ code: "turn_limit", message: "x", retryable: false })].reduce(applyEvent, initialConsoleState);
    expect(state.notice).toMatchObject({ code: "turn_limit", retryable: false });

    const html = renderToStaticMarkup(
      createElement(ErrorNotice, { notice: state.notice!, busy: false, onRetry() {}, onDismiss() {}, onNewSession() {} }),
    );

    expect(html).toContain("This conversation turn got too long. Try a shorter question.");
    expect(html).not.toContain("Retry");
  });
});
