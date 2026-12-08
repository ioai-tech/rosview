import { Group, Panel, Separator, type GroupProps, type PanelProps, type SeparatorProps } from "react-resizable-panels"

import { cn } from "@/shared/lib/utils"

const ResizablePanelGroup = ({ className, ...props }: GroupProps) => (
  <Group
    className={cn(
      "min-h-0 min-w-0 flex-1 data-[panel-group-direction=vertical]:flex-col",
      className,
    )}
    {...props}
  />
)

const ResizablePanel = ({ className, ...props }: PanelProps) => (
  <Panel className={cn("min-h-0 min-w-0", className)} {...props} />
)

/**
 * Clean, minimal splitter matching `@ioai/lerobot-studio`'s `ResizableSidebar`:
 * quiet 1-token hairline that highlights subtly on hover/focus with no floating pill chrome.
 */
const ResizableHandle = ({
  className,
  withHandle: _withHandle,
  ...props
}: SeparatorProps & {
  withHandle?: boolean
}) => (
  <Separator
    className={cn(
      "relative hidden h-full w-1 shrink-0 cursor-col-resize bg-border/60 transition-colors duration-150 hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-hidden md:block aria-[orientation=horizontal]:h-1 aria-[orientation=horizontal]:w-full aria-[orientation=horizontal]:cursor-row-resize",
      className,
    )}
    {...props}
  />
)

export { ResizableHandle, ResizablePanel, ResizablePanelGroup }
