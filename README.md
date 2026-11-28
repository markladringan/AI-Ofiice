# Pixel AI Office

Pixel AI Office is a desktop project for running and coordinating AI command-line harnesses on your computer. It has an angled pixel office, task chat, live run output, a Markdown Brain, configurable departments, and agents with senior and worker roles. Task data and Brain documents are stored locally in SQLite.

The source is built with Tauri 2, React, TypeScript, Rust, and SQLite. The angled office uses lightweight layered pixel art. The desktop app launches harnesses installed on the same computer. Each harness needs its own installation and sign-in.

## Put the source on your Desktop

Download `AI-Office-source.zip` from this chat. In Windows File Explorer, open the ZIP and extract its **contents** into `Desktop\AI Office`. The folder should then contain `package.json`, `src`, and `src-tauri`. The cloud workspace used to create the source does not automatically sync files into your PC's Desktop folder.

## Run on Windows while developing

Install these tools first:

- Node.js 22 LTS and Git
- Rust through [rustup](https://rustup.rs/)
- Microsoft C++ Build Tools with **Desktop development with C++**
- Microsoft Edge WebView2 Runtime, which is included with current Windows 11 installations

Open PowerShell in the project folder and run:

```powershell
npm install
npm run tauri dev
```

On Windows, you can also double-click `START-DESKTOP.bat` after installing the tools above. Double-click `START-PREVIEW.bat` for the visual browser preview.

The app opens in a desktop window. Saving React or office scene files refreshes the window. Saving Rust files recompiles the backend and restarts the app. Keep the command running while developing.

To inspect the interface in a regular browser, run `npm run dev` and open `http://localhost:1420`. This is a visual preview with sample data. Use `npm run tauri dev` for real tasks, Brain changes, and CLI agents.

To make a Windows installer for local use:

```powershell
npm run tauri build
```

Look under `src-tauri\target\release\bundle\` for the generated installer. You can install it on your own PC without publishing it. Run a real harness from the installed app too, because its executable lookup can differ from PowerShell.

## Run on macOS

Install Node.js 22 LTS, Git, Rust through rustup, and the Xcode command line tools. From the project folder:

```bash
npm install
npm run tauri dev
```

Run `npm run tauri build` on a Mac to create the macOS app bundle. Each Mac needs its own installed harnesses and sign-ins. Test executable paths on each operating system. The macOS bundle you share with other people may need Apple code signing and notarization.

## Configure the office

1. In **Office**, set the local project folder the harnesses should work in. Use a disposable Git repository for the first test.
2. In **Harnesses**, add a CLI name, executable path, arguments, and input mode. `arg` replaces `{prompt}` with the task context or `{prompt_file}` with a temporary Markdown file path. `stdin` writes the task context to the process input. Enter one argument per line where the form asks for arguments.
3. Assign a registered harness to the Planning, Dev, QA, and Design senior agents. Add workers and choose their harnesses when you want separate agents. A senior can also handle a worker assignment itself.
4. In **Brain**, drop `.md` files containing rules or skills. The app stores their contents and includes them in future agent prompts. Dropping a file with the same name and type updates its stored copy. You can also edit an entry in the app.
5. In **Tasks**, send a task to Planning. Planning chooses a department. A QA failure is handed to Dev for a correction, then returns to QA for verification. The loop stops after a bounded number of attempts. Each run has saved output you can inspect.
6. In **Build Office**, start with the default rooms or choose **Empty floor**. Add departments, Pantry, and Lounge. Select a room to change its horizontal grid position or add desks. Hiring beyond a department's desk capacity adds an annex automatically.

Any CLI can be registered as a harness when it accepts a task from an argument or standard input and prints a response. Planning and QA automation require the CLI to follow the JSON response instructions in their prompts. Choose the noninteractive mode supplied by each CLI. A terminal-first CLI that requires manual typing needs its own interactive adapter.

The run drawer streams and saves CLI output. It currently provides read-only output and a stop control. Typing into an interactive CLI session requires a PTY adapter.

On Windows, choose a native executable when available. If a CLI is installed through an npm `.cmd` or `.bat` launcher, use `node.exe` with that CLI's JavaScript entry file for argument-based prompts. The runner rejects prompt arguments passed directly to batch launchers because they can reinterpret task text as shell commands. For large Brain files, prefer `{prompt_file}` or a CLI mode that reads standard input.

## Test routing without AI accounts

The included demo harness exercises Planning → QA → Dev → QA with deterministic responses. It does not inspect or edit your project. It writes a marker in your system temporary directory to represent a completed Dev handoff.

First reset its state:

```powershell
node examples/demo-harness.mjs --reset
```

Register a harness named **Demo** with your Node executable as the command. On Windows, this is often `C:\Program Files\nodejs\node.exe`. Set mode to `arg` and enter these two arguments on separate lines, using the actual path to your project:

```text
C:\path\to\AI Office\examples\demo-harness.mjs
{prompt}
```

Assign **Demo** to all three senior agents. Send a task such as **Check if the sample function is working**. Planning should choose QA. QA reports a demo issue, Dev completes a demo handoff, and QA passes on its second check. Open the runs to watch the output. The demo marker belongs to that task ID, so separate tasks do not share its result.

## Local data and limits

The app uses the operating system's application data folder for SQLite history, Brain entries, and task Git worktrees. In a Git project, Dev work is placed on a task branch named `office/task-<task ID>` in a separate worktree. Review the changed files and merge the branch when you want those changes in your main project. If the selected folder is not a Git repository, agents run directly in that folder. Set the CLI executable explicitly if the installed app cannot find it through `PATH`.

The starter office uses the included detailed isometric pixel artwork with moving agent sprites and clickable rooms. Custom layouts use matching modular room artwork, so rooms can be added and moved. The scene is a fixed-angle 2.5D view; it does not have a free camera.

The runner starts with two concurrent CLI processes. You can set the limit from one to four in Harnesses. Additional assignments wait for a slot. The office scene can show more agents than the number currently running. CLI tasks, builds, tests, and local AI models can use substantially more memory than the office scene.
