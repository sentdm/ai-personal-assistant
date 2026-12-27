"use client";

import { useEffect } from "react";

/**
 * Keeps aria-invalid and aria-describedby synchronized with CSS :user-invalid
 * (and supplies a JS fallback class where :user-invalid is unsupported), plus
 * announces newly surfaced field errors through a single polite live region.
 */
export function FormValidationSync({ formId }: { formId: string }) {
  useEffect(() => {
    const form = document.getElementById(formId) as HTMLFormElement | null;
    if (!form) return;

    const nativeUserInvalid = CSS.supports("selector(:user-invalid)");
    const dirty = new WeakMap<
      HTMLElement,
      { interacted: boolean; blurred: boolean }
    >();
    const flagged = new WeakSet<HTMLElement>();
    const announced = new WeakSet<HTMLElement>();

    const announcer = document.createElement("div");
    announcer.setAttribute("aria-live", "polite");
    announcer.className = "visually-hidden";
    document.body.append(announcer);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastEl: HTMLElement | undefined;

    const linkError = (el: HTMLElement, shown: boolean) => {
      const errorId = el.dataset.error;
      if (!errorId) return;
      const ids = (el.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .filter((id) => id && id !== errorId);
      if (shown) ids.push(errorId);
      if (ids.length > 0) el.setAttribute("aria-describedby", ids.join(" "));
      else el.removeAttribute("aria-describedby");
    };

    const announceError = (el: HTMLElement) => {
      const errorId = el.dataset.error;
      if (!errorId) return;
      const errNode = document.getElementById(errorId);
      if (!errNode) return;
      const text = errNode.textContent?.replace(/\s+/g, " ").trim() ?? "";
      if (!text) return;
      clearTimeout(timer);
      announcer.textContent = "";
      lastEl = el;
      timer = setTimeout(() => {
        announcer.textContent = text;
      }, 500);
    };

    const sync = (target: EventTarget | null, announce = false) => {
      if (!(
        target instanceof HTMLInputElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement
      )) {
        return;
      }
      const isInvalid = nativeUserInvalid
        ? target.matches(":user-invalid")
        : (() => {
            const st = dirty.get(target);
            if (!st?.blurred || !st.interacted) return false;
            const valid = target.validity.valid;
            target.classList.toggle("user-invalid-fallback", !valid);
            target.classList.toggle("user-valid-fallback", valid);
            return !valid;
          })();

      if (isInvalid) {
        if (announce && !announced.has(target)) {
          announceError(target);
          announced.add(target);
        }
        target.setAttribute("aria-invalid", "true");
        linkError(target, true);
        flagged.add(target);
      } else if (
        flagged.has(target) ||
        target.getAttribute("aria-invalid") !== "true"
      ) {
        target.setAttribute("aria-invalid", "false");
        linkError(target, false);
        flagged.delete(target);
        announced.delete(target);
        if (lastEl === target) {
          clearTimeout(timer);
          announcer.textContent = "";
        }
      }
    };

    form.querySelectorAll("input, select, textarea").forEach((el) => {
      if (!el.hasAttribute("aria-invalid"))
        el.setAttribute("aria-invalid", "false");
    });

    const onBlur = (e: Event) => {
      if (e.target instanceof HTMLElement) {
        const st = dirty.get(e.target) ?? { interacted: false, blurred: false };
        st.blurred = true;
        dirty.set(e.target, st);
      }
      sync(e.target, true);
    };
    const onInput = (e: Event) => {
      if (e.target instanceof HTMLElement) {
        const st = dirty.get(e.target) ?? { interacted: false, blurred: false };
        st.interacted = true;
        dirty.set(e.target, st);
      }
      sync(e.target);
    };
    const onChange = (e: Event) => {
      if (e.target instanceof HTMLElement) {
        const st = dirty.get(e.target) ?? { interacted: false, blurred: false };
        st.interacted = true;
        st.blurred = true;
        dirty.set(e.target, st);
      }
      sync(e.target, true);
    };
    const onInvalid = (e: Event) => {
      if (e.target instanceof HTMLElement) {
        dirty.set(e.target, { interacted: true, blurred: true });
        announced.add(e.target);
      }
      sync(e.target);
    };

    form.addEventListener("blur", onBlur, true);
    form.addEventListener("input", onInput);
    form.addEventListener("change", onChange, true);
    form.addEventListener("invalid", onInvalid, true);

    return () => {
      clearTimeout(timer);
      announcer.remove();
      form.removeEventListener("blur", onBlur, true);
      form.removeEventListener("input", onInput);
      form.removeEventListener("change", onChange, true);
      form.removeEventListener("invalid", onInvalid, true);
    };
  }, [formId]);

  return null;
}
