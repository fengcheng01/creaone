import { createLowlight } from "lowlight";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import css from "highlight.js/lib/languages/css";
import xml from "highlight.js/lib/languages/xml";
import sql from "highlight.js/lib/languages/sql";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import java from "highlight.js/lib/languages/java";
import go from "highlight.js/lib/languages/go";
import rust from "highlight.js/lib/languages/rust";
import cpp from "highlight.js/lib/languages/cpp";
import diff from "highlight.js/lib/languages/diff";

const lowlight = createLowlight({ javascript, typescript, python, css, xml, sql, json, bash, java, go, rust, cpp, diff });
self.onmessage = ({ data: { language, text } }) => {
  if (lowlight.registered(language)) self.postMessage(lowlight.highlight(language, text).children);
  else self.postMessage(null);
};
