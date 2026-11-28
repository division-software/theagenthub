import { Composition } from "remotion";
import { Intro, INTRO_DURATION } from "./Intro";
import { WakeDemo, WAKE_DURATION } from "./WakeDemo";
import { Story, STORY_DURATION } from "./Story";
import { Tour, TOUR_DURATION } from "./Tour";
import { Orchestrate, ORCHESTRATE_DURATION } from "./Orchestrate";
import { Workers, WORKERS_DURATION } from "./Workers";
import { AutoJoin, AUTOJOIN_DURATION } from "./AutoJoin";
import { Problem, PROBLEM_DURATION } from "./Problem";
import { WhatItIsNot, WHAT_IT_IS_NOT_DURATION } from "./WhatItIsNot";
import { WhatItIs, WHAT_IT_IS_DURATION } from "./WhatItIs";

const common = { fps: 30, width: 1920, height: 1080 };

export const Root: React.FC = () => (
  <>
    <Composition id="AgentHubIntro" component={Intro} durationInFrames={INTRO_DURATION} {...common} />
    <Composition id="WakeDemo" component={WakeDemo} durationInFrames={WAKE_DURATION} {...common} />
    <Composition id="Story" component={Story} durationInFrames={STORY_DURATION} {...common} />
    <Composition id="Tour" component={Tour} durationInFrames={TOUR_DURATION} {...common} />
    <Composition id="Orchestrate" component={Orchestrate} durationInFrames={ORCHESTRATE_DURATION} {...common} />
    <Composition id="Workers" component={Workers} durationInFrames={WORKERS_DURATION} {...common} />
    <Composition id="AutoJoin" component={AutoJoin} durationInFrames={AUTOJOIN_DURATION} {...common} />
    <Composition id="Problem" component={Problem} durationInFrames={PROBLEM_DURATION} {...common} />
    <Composition id="WhatItIsNot" component={WhatItIsNot} durationInFrames={WHAT_IT_IS_NOT_DURATION} {...common} />
    <Composition id="WhatItIs" component={WhatItIs} durationInFrames={WHAT_IT_IS_DURATION} {...common} />
  </>
);
