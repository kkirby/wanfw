import { buildOverview } from "../../lib/overview";
import { OverviewLive } from "./overview-live";

export const dynamic = "force-dynamic";

export const metadata = { title: "Overview · wanfw" };

export default async function OverviewPage() {
  return <OverviewLive initial={await buildOverview()} />;
}
