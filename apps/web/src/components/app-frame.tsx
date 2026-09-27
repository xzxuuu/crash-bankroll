"use client";

import type { ReactNode } from "react";
import type { SocketConnectionState } from "@/hooks/use-crash-socket";
import { SiteHeader } from "@/components/site-header";

interface AppFrameProps {
  readonly children: ReactNode;
  readonly connection: SocketConnectionState;
}

export function AppFrame({ children, connection }: AppFrameProps) {
  return (
    <div className="app-frame">
      <SiteHeader connection={connection} />
      <main>{children}</main>
      <footer className="site-footer shell">
        <span>ORBIT / CRASH PROTOCOL</span>
        <span>Transparent outcomes. Deliberate risk.</span>
      </footer>
    </div>
  );
}
