// Single place that imports the eight generated chart manifests.
//
// Before this, the same eight-import block plus a lookup literal was repeated in
// five files (and twice inside embed/[topic]/[slug].astro, once unused), so the
// `as unknown as VizManifest` cast appeared 40 times with nothing validating it.
//
// The manifests are gitignored build artifacts written by scripts/fetch-data.mjs
// during prebuild/predev. They do not exist on a fresh checkout — that is why
// `astro check` has to run after the build, not before.
import inflation from "~/data/charts-manifest-inflation.json";
import gdp from "~/data/charts-manifest-gdp.json";
import trade from "~/data/charts-manifest-trade.json";
import employment from "~/data/charts-manifest-employment.json";
import productivity from "~/data/charts-manifest-productivity.json";
import rates from "~/data/charts-manifest-rates.json";
import housing from "~/data/charts-manifest-housing.json";
import energy from "~/data/charts-manifest-energy.json";
import { vizTopics, type ChartEntry, type VizManifest, type VizTopic } from "~/data/visualizations";

/** Every topic's manifest, keyed by topic slug. */
export const manifestsByTopic: Record<string, VizManifest> = {
  inflation: inflation as unknown as VizManifest,
  gdp: gdp as unknown as VizManifest,
  trade: trade as unknown as VizManifest,
  employment: employment as unknown as VizManifest,
  productivity: productivity as unknown as VizManifest,
  rates: rates as unknown as VizManifest,
  housing: housing as unknown as VizManifest,
  energy: energy as unknown as VizManifest,
};

/** Charts for one topic; [] when the manifest is an empty stub or absent. */
export function chartsFor(topicSlug: string): ChartEntry[] {
  return manifestsByTopic[topicSlug]?.charts ?? [];
}

/** Topics that actually have charts — housing and energy are often empty. */
export function topicsWithCharts(): VizTopic[] {
  return vizTopics.filter((t) => chartsFor(t.slug).length > 0);
}

/** Flat (topic, chart) pairs — the shape both [slug] routes need. */
export function allCharts(): { topic: VizTopic; chart: ChartEntry }[] {
  return vizTopics.flatMap((topic) =>
    chartsFor(topic.slug).map((chart) => ({ topic, chart })),
  );
}
