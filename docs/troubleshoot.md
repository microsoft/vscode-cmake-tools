# Troubleshoot CMake Tools

## Common Issues and Resolutions

### Error: CMake Tools is unable to provide IntelliSense configuration

If you see a message that CMake Tools can't provide IntelliSense configuration, or see that #include directives are not resolving in the editor (the #include directive has a green underline), this means that the relevant source file is not attached to a CMake target.

If the file that receives this message is outside of your project, it is safe to ignore it.

If you are receiving this message for files within your project, you probably need to add the source file to a target.

This issue is most common with header files in a project. Header files should be included in the source list of a target. Even though CMake will not try to compile or process these headers in any special way, CMake Tools uses this information to provide a better user experience.

### Green squiggles beneath #include directives

See above.

### Debugging ignores launch.json

If the **Debug** button and Debug target features are ignoring your `launch.json` file, refer to [Debug using a launch.json file](debug-launch.md#debug-using-a-launchjson-file).

> **Important:** The target debugging feature is restricted to launching target executables with a default configuration in the `ms-vscode.cpptools` debugging engine.

### CMake from MSYS2 or Cygwin fails on Windows

On Windows, CMake Tools expects CMake to be a native Windows program: it passes Windows paths to CMake and expects Windows paths in CMake's replies. A CMake built for the MSYS2 or Cygwin runtime, such as the `cmake` package of the MSYS2 `MSYS` environment (`/usr/bin/cmake`) or of Cygwin, uses POSIX paths instead, so configuring fails or creates folders named after a drive letter, such as `C`, in the project.

Point `cmake.cmakePath`, or `cmakeExecutable` in a configure preset, to a native Windows CMake: the installer from [cmake.org](https://cmake.org/download/), the CMake that comes with Visual Studio, or the CMake of an MSYS2 environment that builds native Windows programs, such as the `mingw-w64-ucrt-x86_64-cmake` package of UCRT64. These also work with MinGW compilers. The [`cmake.shell`](cmake-settings.md) setting runs CMake through another shell, but it doesn't translate paths, so it doesn't make a CMake built for the MSYS2 or Cygwin runtime work. To build programs for the MSYS2 or Cygwin runtime, use the CMake of that environment from its own terminal.

### Reset CMake Tools extension state

CMake Tools persists workspace settings for things like the active target and variant. If this state is corrupted or inconsistent, open the VS Code command pallette and reset it by running the **CMake: Reset CMake Tools extension state** command.

Resetting the state will automatically reload the current workspace.

### Increase the logging level

CMake Tools provides optional logging that isn't enabled by default. Use the [cmake.loggingLevel](cmake-settings.md) setting to increase the amount of output written to the _CMake/Build_ output channel.

### Check the log file

Regardless of the user-visible log level, CMake Tools writes all log entries, for all levels, to a user-local log file. Open the VS Code command pallette and run the **CMake: Open the CMake Tools log file** command to view this log file.

This file is user-local, not workspace-local. This file includes all log entries since the extension was installed and may be very large.

## Get help

Check the [CMake Tools issue tracker](https://github.com/microsoft/vscode-cmake-tools/issues) and [What's New](../CHANGELOG.md) to see if your issue is already known/solved before submitting a question or bug report. Feel free to open an issue if your problem hasn't been reported.
