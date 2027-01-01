import { memo } from "react";
import { Box } from "lucide-react";
import { bundledIconUrl } from "@/shared/ui/Icon";
import type { FloorDevice } from "./routing";

interface MachineArtworkProps {
  buildingId: string;
  width: number;
  depth: number;
  selected?: boolean;
}

const chalk = "#1a2b40";
const ink = "#8daec1";
const glass = "#25595e";
const glassInk = "#9bdfd4";
const orangeInk = "#ffc18c";
const highlight = "#cbdce5";

/** The icon identifies the building. Its frame and ports keep their plan dimensions. */
export const MachineArtwork = memo(function MachineArtwork({
  buildingId, width, depth, selected = false,
}: MachineArtworkProps) {
  const icon = bundledIconUrl(buildingId);
  const size = Math.min(width, depth) * .76;
  const x = (width - size) / 2;
  const y = (depth - size) / 2;
  return (
    <g aria-hidden="true" data-machine-art={buildingId}>
      <rect width={width} height={depth} rx=".35" fill={chalk}
        stroke={selected ? "#68dff3" : "#66839c"} strokeWidth={selected ? ".25" : ".18"} />
      <rect x=".32" y=".32" width={width - .64} height={depth - .64} rx=".25"
        fill="#233a51" stroke="#35536c" strokeWidth=".09" />
      {icon
        ? <image href={icon} x={x} y={y} width={size} height={size} pointerEvents="none" />
        : <Box x={x} y={y} width={size} height={size} stroke={ink} strokeWidth="1.25" pointerEvents="none" />}
    </g>
  );
});

interface DeviceArtworkProps {
  kind: FloorDevice["kind"] | "lift";
  vertical?: "up" | "down";
}

function DeviceFace({ kind, vertical }: DeviceArtworkProps) {
  switch (kind) {
    case "splitter":
      return <path d="M-1 0H1m-1.15 0 .53-.7h.6m-1.13.7.53.7h.6" />;
    case "merger":
      return <path d="M-1 0H1M-1-.7h.6l.55.7M-1 .7h.6l.55-.7" />;
    case "junction":
      return <><path d="M-.94 0H.94M0-.94V.94" /><circle r=".26" fill={glass} /></>;
    case "entry":
      return <path d="M-.91 0H.72m-.51-.46L.72 0l-.51.46M-.98-.59v1.18" />;
    case "exit":
      return <path d="M-.69 0H.93m-.52-.46L.93 0l-.52.46M.99-.59v1.18" />;
    case "lift":
    case "riser":
      return <><path d="M-.77-.77H.77M-.77.77H.77M-.66-.58V.58M.66-.58V.58" />
        <path d="M0 .5V-.5M-.27-.22 0-.5l.27.28" transform={vertical === "down" ? "rotate(180)" : undefined} /></>;
  }
}

/** The device symbol describes its role; the tracks show its active faces. */
export const DeviceArtwork = memo(function DeviceArtwork({ kind, vertical }: DeviceArtworkProps) {
  const isLift = kind === "lift" || kind === "riser";
  const accent = isLift || kind === "junction" ? glassInk
    : kind === "entry" ? "#94dfb7" : kind === "exit" ? "#c0c8f8" : orangeInk;
  const inset = isLift ? 1.34 : 1.92;
  const face = isLift || kind === "junction" ? glass
    : kind === "splitter" || kind === "merger" ? "#453728" : chalk;
  return (
    <g aria-hidden="true">
      <rect x={-inset + .13} y={-inset + .16} width={inset * 2 - .06} height={inset * 2 - .09}
        rx=".35" fill="#080e18" opacity=".48" />
      <rect x={-inset} y={-inset} width={inset * 2 - .15} height={inset * 2 - .15} rx=".3"
        fill={face} stroke={ink} strokeWidth=".13" />
      <path d={`M${-inset + .32} ${-inset + .21}H${inset - .47}`} stroke={highlight} strokeWidth=".12" />
      <g fill="none" stroke={accent} strokeWidth=".23" strokeLinecap="round" strokeLinejoin="round">
        <DeviceFace kind={kind} vertical={vertical} />
      </g>
    </g>
  );
});
