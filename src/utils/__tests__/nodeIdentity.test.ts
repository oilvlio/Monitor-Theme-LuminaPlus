import { describe, expect, it } from "vitest";
import type { MonitorNode } from "@/types/models";
import {
  collectMatchingNodeUuids,
  normalizeNodeIdentityList,
} from "@/utils/nodeIdentity";

function node(partial: Partial<MonitorNode> & Record<string, unknown>): MonitorNode {
  return { id: 0, name: "", ...partial } as MonitorNode;
}

describe("normalizeNodeIdentityList", () => {
  it("splits on newlines / commas / semicolons, trims and dedupes", () => {
    expect(normalizeNodeIdentityList("a, b\nc；a ; ")).toEqual(["a", "b", "c"]);
    expect(normalizeNodeIdentityList(["x", " x ", ""])).toEqual(["x"]);
    expect(normalizeNodeIdentityList(undefined)).toEqual([]);
  });
});

describe("collectMatchingNodeUuids", () => {
  const nodes = [
    node({ id: 1, name: "东京-01" }),
    node({ id: 2, name: "Osaka" }),
    node({ id: 3, name: "HK", display_name: "香港节点" }),
  ];

  it("matches by name (case-insensitive) and by id", () => {
    const matched = collectMatchingNodeUuids(nodes, ["东京-01", "osaka"]);
    expect([...matched].sort()).toEqual(["1", "2"]);
  });

  it("matches on alternate identity fields like display_name", () => {
    expect([...collectMatchingNodeUuids(nodes, ["香港节点"])]).toEqual(["3"]);
  });

  it("returns an empty set when the list is empty or nothing matches", () => {
    expect(collectMatchingNodeUuids(nodes, []).size).toBe(0);
    expect(collectMatchingNodeUuids(nodes, ["不存在"]).size).toBe(0);
  });
});
