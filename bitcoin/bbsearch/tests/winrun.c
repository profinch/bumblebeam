// winrun PROGRAM ARGS...: for tests on Windows. Runs PROGRAM in a console of its own (its output stays this process's
// pipes), ends with its exit code, and ends it when killed. A "c" on stdin sends it the console's Ctrl-C, as
// kill(SIGINT) does elsewhere (node's kill('SIGINT') on Windows just ends a process).
//   x86_64-w64-mingw32-gcc -O2 -o winrun.exe tests/winrun.c
#include <windows.h>
#include <stdio.h>

static DWORD g_pid;
static DWORD WINAPI commands(LPVOID in) {
    char c;
    DWORD n;
    while (ReadFile((HANDLE)in, &c, 1, &n, NULL) && n == 1) {
        if (c != 'c') continue;
        FreeConsole();
        if (!AttachConsole(g_pid)) continue;
        SetConsoleCtrlHandler(NULL, TRUE);      // not for this process
        GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
        Sleep(100);
        FreeConsole();
    }
    return 0;
}

int main(void) {
    // the command line after this program's own name, as it was quoted
    char *cmd = GetCommandLineA();
    if (*cmd == '"') { cmd++; while (*cmd && *cmd != '"') cmd++; if (*cmd) cmd++; }
    else while (*cmd && *cmd != ' ') cmd++;
    while (*cmd == ' ') cmd++;
    if (!*cmd) return 2;
    SetConsoleCtrlHandler(NULL, FALSE);         // "ignore Ctrl-C" is inherited (from sshd, say): not by PROGRAM
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE), job = CreateJobObjectA(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION li;
    ZeroMemory(&li, sizeof li);
    li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &li, sizeof li);
    // its stdin: a pipe at its end, no console (bbsearch alone in a console with a keyboard waits for a key at its end)
    SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
    HANDLE inRead, inWrite;
    if (!CreatePipe(&inRead, &inWrite, &sa, 0)) return 3;
    CloseHandle(inWrite);
    STARTUPINFOA si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof si);
    si.cb = sizeof si;
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = inRead;
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    if (!CreateProcessA(NULL, cmd, NULL, NULL, TRUE, CREATE_NEW_CONSOLE | CREATE_SUSPENDED, NULL, NULL, &si, &pi)) return 3;
    AssignProcessToJobObject(job, pi.hProcess);
    g_pid = pi.dwProcessId;
    ResumeThread(pi.hThread);
    CreateThread(NULL, 0, commands, in, 0, NULL);
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    ExitProcess(code);
}
