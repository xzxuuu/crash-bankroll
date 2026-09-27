import type { Metadata } from "next";
import { StakingDashboard } from "@/components/staking-dashboard";

export const metadata: Metadata = {
  title: "Staking"
};

export default function StakingPage() {
  return <StakingDashboard />;
}
