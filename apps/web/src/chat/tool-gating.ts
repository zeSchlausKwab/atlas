export {
  WORKSPACE_STATE_TOOLS,
  buildGatedToolDefinitions,
  deriveToolGatingState,
  filterChatToolSpecs,
  gatingCacheKey,
  shouldIncludeTool,
  v2ChatToolSpecs,
  type ToolGatingState,
  type ToolSpecEntry,
} from "../../../../packages/chat/src/tool-gating";
export { mapToolSpecs as browserMapInteractionSpecs } from "../../../../packages/chat/src/map-tools";
import { v2ChatToolSpecs } from "../../../../packages/chat/src/tool-gating";

/** Canonical V2 consolidated tool specs (aliased under the legacy export name for existing callers/tests). */
export const allChatToolSpecs = v2ChatToolSpecs;
