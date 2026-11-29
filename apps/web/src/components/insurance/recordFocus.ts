export function focusInsuranceSection(section: HTMLElement, input?: HTMLElement | null) {
  (input ?? section).focus({ preventScroll: true });

  const scroll = section.closest<HTMLElement>(".detail-panel__body");
  if (scroll) {
    const inset = Number.parseFloat(getComputedStyle(scroll).paddingTop) || 0;
    scroll.scrollTop +=
      section.getBoundingClientRect().top - scroll.getBoundingClientRect().top - inset;
  } else {
    section.scrollIntoView?.({ block: "nearest" });
  }
}
