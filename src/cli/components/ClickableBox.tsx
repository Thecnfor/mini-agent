import {
  getBoundingClientRect,
  useOnClick,
  useOnMouseLeave,
  useOnMouseMove,
} from '@ink-tools/ink-mouse';
import { Box, type BoxProps, type DOMElement } from 'ink';
import { useCallback, useRef, useState, type ReactNode } from 'react';

export interface RectBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Strict half-open hit test (`[left, right) x [top, bottom)`) so adjacent rows
 * never overlap by 1 cell (upstream @ink-tools/ink-mouse uses inclusive <=).
 */
export function isPointStrictlyInsideRect(
  x: number,
  y: number,
  rect: RectBounds | undefined,
): boolean {
  return (
    rect !== undefined &&
    x >= rect.left &&
    x < rect.right &&
    y >= rect.top &&
    y < rect.bottom
  );
}

export interface ClickableBoxProps extends Omit<BoxProps, 'children'> {
  onClick?: () => void;
  hoverBorderColor?: BoxProps['borderColor'];
  hoverBackgroundColor?: BoxProps['backgroundColor'];
  children: ReactNode | ((hovered: boolean) => ReactNode);
}

/**
 * Hover- and click-aware Ink Box backed by @ink-tools/ink-mouse.
 * Uses two distinct refs for move/click vs leave because upstream
 * @ink-tools/ink-mouse shares one WeakMap hover flag per ref between
 * mouseEnter and mouseLeave (causing mouseLeave to be swallowed).
 */
export function ClickableBox({
  onClick,
  hoverBorderColor,
  hoverBackgroundColor,
  borderColor,
  backgroundColor,
  children,
  ...boxProps
}: ClickableBoxProps) {
  const moveRef = useRef<DOMElement>(null);
  const leaveRef = useRef<DOMElement>(null);
  const [hovered, setHovered] = useState(false);

  const setBoxRef = useCallback((node: DOMElement | null) => {
    moveRef.current = node;
    leaveRef.current = node;
  }, []);

  useOnClick(
    moveRef,
    onClick
      ? (ev) => {
          if (isPointStrictlyInsideRect(ev.x, ev.y, getBoundingClientRect(moveRef.current))) {
            onClick();
          }
        }
      : undefined,
  );

  useOnMouseMove(moveRef, (ev) => {
    const inside = isPointStrictlyInsideRect(ev.x, ev.y, getBoundingClientRect(moveRef.current));
    setHovered((prev) => (prev === inside ? prev : inside));
  });

  useOnMouseLeave(leaveRef, () => {
    setHovered(false);
  });

  return (
    <Box
      ref={setBoxRef}
      borderColor={hovered && hoverBorderColor ? hoverBorderColor : borderColor}
      backgroundColor={hovered && hoverBackgroundColor ? hoverBackgroundColor : backgroundColor}
      {...boxProps}
    >
      {typeof children === 'function' ? children(hovered) : children}
    </Box>
  );
}
