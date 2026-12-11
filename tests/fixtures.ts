import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Inputs } from "../src/report/ledger.js";

export function terms() {
  return {
    format: "alpine-terms/1", calendar: "MountainYear",
    periods: [{ period: "Winter", from: 0, to: 60 }, { period: "Spring", from: 60, to: 110 }],
    venues: [
      { site: "Ice", area: "North", owner: "Operator", inspector: "NorthWatch", maximum: 15, activities: ["Practice", "Tour"] },
      { site: "Hill", area: "North", owner: "Operator", inspector: "HillWatch", maximum: 12, activities: ["Practice", "Tour"] },
      { site: "Hall", area: "Valley", owner: "HallDesk", inspector: "HallWatch", maximum: 40, activities: ["Tour"] },
    ],
  };
}

export function session(key: string, site: string, activity: string, count: number, from: number, to: number, received = 5) {
  return { type: "session", key, site, activity, from, to, count, received };
}
export function confirmed(session: string, key: string, received: number, revision = 1, disposition = "used") {
  return { type: "observed", key, received, session, revision, disposition };
}

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpine-usage-"));
  const path = (name: string) => join(root, name);
  const json = (name: string, value: unknown) => writeFile(path(name), JSON.stringify(value));
  const wire = (name: string, values: unknown[]) => writeFile(path(name), values.map(value => JSON.stringify(value)).join(""));
  const sled = session("Sled", "Ice", "Practice", 7, 45, 70);
  const walk = session("Walk", "Hill", "Tour", 9, 66, 90);
  const hall = session("HallTour", "Hall", "Tour", 10, 65, 91);
  const sledProof = confirmed("Sled", "SledObserved", 77);
  const walkProof = confirmed("Walk", "WalkObserved", 95);
  const hallProof = confirmed("HallTour", "HallObserved", 94);
  await wire("north.wire", [sled, walk]);
  await wire("ice.wire", [sledProof]);
  await wire("hill.wire", [walkProof]);
  await wire("hall.wire", [hall]);
  await wire("proof.wire", [hallProof]);
  await json("terms.json", terms());
  await json("inventory.json", { channels: [
    { id: "Facilities", file: "north.wire", registrar: "Operator" },
    { id: "IceObserver", file: "ice.wire", registrar: "NorthWatch" },
    { id: "HillObserver", file: "hill.wire", registrar: "HillWatch" },
    { id: "HallFacility", file: "hall.wire", registrar: "HallDesk" },
    { id: "HallObserver", file: "proof.wire", registrar: "HallWatch" },
  ] });
  const input: Inputs = { terms: path("terms.json"), capture: path("inventory.json"), width: 256 };
  return { input, path, json, wire, sled, walk, hall, sledProof, walkProof, hallProof,
    close: () => rm(root, { recursive: true, force: true }) };
}
