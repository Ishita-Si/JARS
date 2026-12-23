"use client";

import type { ComponentType } from "react";
import type { StructKind } from "@/lib/visualization/detect";
import type { ViewProps } from "./common";
import ArrayView from "./ArrayView";
import GridView from "./GridView";
import ListView from "./ListView";
import TreeView from "./TreeView";
import GraphView from "./GraphView";
import { FenwickView, MapView, ObjectView, QueueView, SetView, StackView, UnionFindView } from "./CollectionViews";

/**
 * Visualization registry: structure kind → renderer. Detection (what a value *is*)
 * lives in lib/visualization/detect.ts; adding a structure means adding a kind
 * there and a renderer here. `order` controls stacking (bigger pictures first).
 */
export const VIEWS: Record<StructKind, { view: ComponentType<ViewProps>; order: number }> = {
  graph: { view: GraphView, order: 0 },
  tree: { view: TreeView, order: 1 },
  "nary-tree": { view: TreeView, order: 1 },
  heap: { view: TreeView, order: 2 },
  "linked-list": { view: ListView, order: 3 },
  grid: { view: GridView, order: 4 },
  "union-find": { view: UnionFindView, order: 5 },
  "segment-tree": { view: TreeView, order: 2 },
  fenwick: { view: FenwickView, order: 5 },
  stack: { view: StackView, order: 6 },
  queue: { view: QueueView, order: 6 },
  array: { view: ArrayView, order: 7 },
  string: { view: ArrayView, order: 8 },
  hashmap: { view: MapView, order: 9 },
  set: { view: SetView, order: 9 },
  object: { view: ObjectView, order: 10 },
};
