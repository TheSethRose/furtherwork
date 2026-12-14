/**
 * Package 11: search.
 *
 * `corpus` and `scoring` are pure and shared by the offline benchmark and the
 * database index, so the explanation a reader sees describes the same text the
 * database ranked. `service` owns indexing, scoped search, prior-work
 * suggestions, and relevance feedback.
 */
export * from "./corpus";
export * from "./scoring";
export * from "./service";
