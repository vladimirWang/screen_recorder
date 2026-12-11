import { useState } from "react";

import { Home } from "./Home";
import { RecorderApp } from "./RecorderApp";
import { MediaDedupe } from "./MediaDedupe";

type Tool = "home" | "recorder" | "media";

export default function App() {
  const [tool, setTool] = useState<Tool>("home");

  return (
    <div className="app">
      <div className="app-glow" aria-hidden />

      {tool === "home" && <Home onOpen={setTool} />}
      {tool === "recorder" && <RecorderApp onExit={() => setTool("home")} />}
      {tool === "media" && <MediaDedupe onExit={() => setTool("home")} />}
    </div>
  );
}
