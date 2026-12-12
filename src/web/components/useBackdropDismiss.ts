import { useRef } from "preact/hooks";

// Clicks on a modal <dialog>'s ::backdrop target the dialog itself, as do clicks on
// its padding, so compare the pointer with the dialog box. Both the press and the
// release must land outside: a text selection dragged out of the dialog stays open.
function outside(event: MouseEvent) {
  const dialog = event.currentTarget as HTMLDialogElement;
  if (event.target !== dialog) return false;
  const box = dialog.getBoundingClientRect();
  return (
    event.clientX < box.left ||
    event.clientX > box.right ||
    event.clientY < box.top ||
    event.clientY > box.bottom
  );
}

export function useBackdropDismiss(close: () => void) {
  const pressedOutside = useRef(false);
  return {
    onPointerDown: (event: PointerEvent) => {
      pressedOutside.current = outside(event);
    },
    onClick: (event: MouseEvent) => {
      const dismiss = pressedOutside.current && outside(event);
      pressedOutside.current = false;
      if (dismiss) close();
    },
  };
}
