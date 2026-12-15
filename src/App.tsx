import { useState } from "react";

import { Home } from "./Home";
import { RecorderApp } from "./RecorderApp";
import { MediaDedupe } from "./MediaDedupe";

type Tool = "home" | "recorder" | "media";

export default function App() {
  const [tool, setTool] = useState<Tool>("home");
  const [recorderMode, setRecorderMode] = useState<"record" | "files" | "lock">("record");

  return (
    <div className="app">
      <div className="app-glow" aria-hidden />

      {tool === "home" && (
        <Home
          onOpen={(nextTool, mode) => {
            if (nextTool === "recorder") {
              setRecorderMode(mode ?? "record");
            }
            setTool(nextTool);
          }}
        />
      )}
      {tool === "recorder" && (
        <RecorderApp initialMode={recorderMode} onExit={() => setTool("home")} />
      )}
      {tool === "media" && <MediaDedupe onExit={() => setTool("home")} />}
    </div>
  );
}
