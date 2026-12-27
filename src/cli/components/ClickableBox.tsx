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
 * 严格半开区间命中测试（`[left, right) x [top, bottom)`），避免相邻行
 * 重叠 1 个单元格（上游 @ink-tools/ink-mouse 使用闭区间 <=）。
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
 * 基于 @ink-tools/ink-mouse 的悬停/点击 Ink Box。
 * move/click 与 leave 使用两个不同的 ref：上游 @ink-tools/ink-mouse
 * 在 mouseEnter 与 mouseLeave 之间共用同一个 ref 上的 WeakMap 悬停标记，
 * 导致 mouseLeave 被吞掉。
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
