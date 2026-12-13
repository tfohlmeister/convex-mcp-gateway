import { defineComponent, type ComponentDefinition } from "convex/server";

// Explicit unparameterized annotation keeps the emitted `.d.ts` valid across
// Convex versions where `ComponentDefinition` accepts either one or two type
// parameters (defaulting to `any` / `{}`).
const component: ComponentDefinition = defineComponent("mcpGateway");

export default component;
