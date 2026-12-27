// Boot guard. A classic script that runs before the modules, so that a browser which cannot load or run them
// still says so in words (docs/RUNTIME_SPEC.md section 9: "Errors are shown as text, never as a blank page").
// Written in the oldest dialect on purpose. main.js calls defconBoot.started() as its first statement and
// reports its own errors from then on.
//
// When the modules do not arrive, the cause is not always the connection, and the text must not send
// anybody looking there for nothing:
//   - A page opened as a file has no web server behind it, and browsers do not load modules from files.
//   - A page in a sandbox without "allow-same-origin" (a sandboxed frame) has no origin of its own. Its
//     modules, plates and sounds are then requests to a foreign server for the browser, which hands them
//     over only if the server sends "Access-Control-Allow-Origin". Whether that is what happened can be
//     found out by asking for the module once more, in two ways: a request like the browser's own tells
//     whether the header is there, and one that does not ask to read the answer ("no-cors") gets through
//     to any server that is there at all. Header missing, server there: it was the header. Nothing gets
//     through: the connection. Header there: some other part is missing, as on any page.
(function () {
  "use strict";

  var started = false;
  var failed = false;

  var TITLE = "The board could not start";
  var CONNECTION = "A part of the page could not be loaded. Check the connection and reload the page.";
  var AS_FILE =
    "The page was opened as a file. Browsers load the parts of a page like this one only from a web server: " +
    "serve the folder (for example with \"node app/tools/serve.mjs\") and open the address it prints.";
  var SANDBOX_REFUSED = ", and this server does not. Send the header, or add \"allow-same-origin\" to the sandbox.";
  var SANDBOX_UNSURE = ". If the server sends it, check the connection and reload the page.";
  /** How long the two questions to the server may take before the text stays as it is. */
  var PROBE_MS = 8000;

  function sandboxText(end) {
    var framed = false;
    try {
      framed = window.top !== window.self;
    } catch (e) {
      framed = true;
    }
    return (
      "The page runs in a " + (framed ? "sandboxed frame" : "sandbox") + " without \"allow-same-origin\". There a browser loads the " +
      "parts of the page only if the server sends the header \"Access-Control-Allow-Origin\"" + end
    );
  }

  function fail(title, text, again) {
    if (failed && !again) return;
    failed = true;
    try {
      var loading = document.getElementById("loading");
      var progress = document.getElementById("progress");
      var message = document.getElementById("message");
      var stage = document.getElementById("stage");
      if (loading) loading.hidden = true;
      if (progress) progress.hidden = true;
      if (!message) return;
      while (message.firstChild) message.removeChild(message.firstChild);
      var heading = document.createElement("h1");
      heading.className = "message-title";
      heading.textContent = title;
      var para = document.createElement("p");
      para.className = "message-text";
      para.textContent = text;
      message.appendChild(heading);
      message.appendChild(para);
      message.hidden = false;
      if (stage) stage.setAttribute("data-message", "true");
    } catch (e) {
      /* nothing left to say it with */
    }
  }

  /** "null": this document has no origin of its own (a sandbox without allow-same-origin, a file, a data: URL). */
  function originOf() {
    try {
      if (typeof window.origin === "string") return window.origin;
      return String(window.location.origin);
    } catch (e) {
      return "";
    }
  }

  /**
   * The module did not arrive in a document without an origin. Say what is known at once, then ask the
   * server and say which of the causes it was.
   */
  function sandboxed(src) {
    fail(TITLE, sandboxText(SANDBOX_UNSURE));
    if (!src || typeof window.fetch !== "function") return;
    var settled = false;
    var timer = null;
    var ctrl = null;
    function settle(text) {
      if (settled || started) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (text) fail(TITLE, text, true);
    }
    function ask(mode, yes, no) {
      window.fetch(src, { mode: mode, cache: "no-store", credentials: "omit", signal: ctrl ? ctrl.signal : undefined }).then(yes, no);
    }
    try {
      ctrl = typeof AbortController === "function" ? new AbortController() : null;
      timer = setTimeout(function () {
        settle("");
        try {
          if (ctrl) ctrl.abort();
        } catch (e) {
          /* the text stays as it is */
        }
      }, PROBE_MS);
      ask(
        "cors",
        function () {
          settle(CONNECTION); // the header is there: another part of the page is missing
        },
        function () {
          ask(
            "no-cors",
            function () {
              settle(sandboxText(SANDBOX_REFUSED)); // the server answers, but not to a page without an origin
            },
            function () {
              settle(CONNECTION); // nothing gets through at all
            }
          );
        }
      );
    } catch (e) {
      settle("");
    }
  }

  function onError(e) {
    if (started || !e) return;
    var target = e.target;
    if (target && target !== window && target.tagName === "SCRIPT") {
      // the module, or one of the modules it imports, did not arrive
      if (failed) return;
      if (window.location.protocol === "file:") fail(TITLE, AS_FILE);
      else if (originOf() === "null") sandboxed(target.src);
      else fail(TITLE, CONNECTION);
    } else if (target === window && e.message) {
      fail(TITLE, "This browser could not run the page (" + e.message + "). A current version of Chrome, Edge, Safari or Firefox shows the board.");
    }
  }

  window.addEventListener("error", onError, true);

  window.defconBoot = {
    started: function () {
      started = true;
      window.removeEventListener("error", onError, true);
    },
    fail: fail
  };

  if (!("noModule" in HTMLScriptElement.prototype)) {
    fail("This browser is too old for the board", "It cannot load JavaScript modules. A current version of Chrome, Edge, Safari or Firefox shows the board.");
  }
})();
