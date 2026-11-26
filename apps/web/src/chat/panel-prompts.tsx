const REGIONAL_PROMPTS = [
  [
    "Make a three-panel water postcard",
    "Create a three-panel map postcard called Ways of meeting water. Read the regional scene. Draw the mapped island in Vienna, one bridge in Bratislava and a reedbed on Neusiedler See / Fertő. Give each panel a short caption and cite its OSM ID.",
  ],
  [
    "Draw an imaginary ferry festival",
    "On the Vienna reach, imagine 80 passengers on the west passage and 40 on the east. Draw both prepared passages, use a distinct color for each, and label the scenario counts. Explain which passes under the mapped bridge and which conditions are unknown.",
  ],
  [
    "Find where the map falls silent",
    "Compare what the scene establishes about walking across the Vienna island paving, passing beneath a Bratislava bridge and paddling from a lake marina to a reedbed. Draw one piece of mapped evidence for each and name the first fact you would need to check in the field.",
  ],
] as const;

const DEFAULT_PROMPTS = [
  [
    "Benches in Stadtpark, from anywhere",
    "Find all mapped park benches inside Stadtpark in Vienna, excluding Stadtpark-Kinderpark, regardless of my current view. Resolve its mapped park boundary first; ask me if the place is ambiguous. Show the park and benches and report coverage.",
  ],
  [
    "Count & highlight tall buildings",
    "In the analysis area, count buildings with known or estimated height at least 20 metres. Report unknown heights separately and highlight the tall buildings. Use the same cached workspace for the analysis.",
  ],
  [
    "Walk across the two maps",
    "Find Handelskai 300 and Kaiserstraße in Vienna. Show the address candidates and draw a walking route between them if both are unambiguous.",
  ],
  [
    "Paint the skyline",
    "Color the buildings in the analysis area by height: under 10 m, 10–20 m, 20–30 m, and 30 m or more; unknown heights in gray. Add a legend with counts and units. Label only the five tallest buildings with their heights and distinguish estimates. Reuse the cached workspace.",
  ],
  [
    "Buildings near water",
    "In this analysis area, prepare water and buildings with geometry. Make a 100-metre water buffer, union it, and select buildings that intersect it. Show the water and selected buildings with a legend. Report retained counts and clarify this is proximity, not flood risk.",
  ],
  [
    "Roads & rails, measured",
    "Measure the retained road and railway features in this analysis area after clipping them to its bounds. Compare their length distributions in linked histograms in metres. Explain that OSM ways and parallel tracks are separate features, not necessarily whole named streets or rail lines.",
  ],
  [
    "What does this map know?",
    "What kinds of map data can you use here, and which operations can run from cached data on this device?",
  ],
] as const;

export function WelcomePrompts({
  disabled,
  showAutomaticPrompt,
  showRegionalPrompts,
  onSelect,
}: {
  disabled: boolean;
  showAutomaticPrompt: boolean;
  showRegionalPrompts: boolean;
  onSelect: (prompt: string) => void;
}) {
  return (
    <>
      {showAutomaticPrompt && (
        <div className="chat-welcome">
          <button
            disabled={disabled}
            onClick={() =>
              onSelect(
                "Find a named island with mapped water evidence anywhere in this archive using scene_find. Choose one, draw the island and the water it touches, cite their OSM IDs, and explain what the geometry establishes.",
              )
            }
          >
            Discover an island and its water ↗
          </button>
        </div>
      )}
      {showRegionalPrompts ? (
        <div className="chat-welcome">
          <p className="eyebrow">TRY A QUESTION</p>
          {REGIONAL_PROMPTS.map(([title, prompt]) => (
            <button
              key={title}
              disabled={disabled}
              onClick={() => onSelect(prompt)}
            >
              {title} <span>↗</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="chat-welcome">
          <p className="eyebrow">TRY A QUESTION</p>
          {DEFAULT_PROMPTS.map(([title, prompt]) => (
            <button
              key={title}
              disabled={disabled}
              onClick={() => onSelect(prompt)}
            >
              {title} <span>↗</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
