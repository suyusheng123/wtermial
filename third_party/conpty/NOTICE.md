# ConPTY (bundled)

`x64/conpty.dll` and `x64/OpenConsole.exe` come unmodified from the NuGet
package **Microsoft.Windows.Console.ConPTY 1.25.261109001**
(published 2026-11-11 by Microsoft, built from https://github.com/microsoft/terminal).

- Source: https://api.nuget.org/v3-flatcontainer/microsoft.windows.console.conpty/1.25.261109001/microsoft.windows.console.conpty.1.25.261109001.nupkg
- Package SHA512 (matches nuget.org catalog): `wA6Fbai2mUlsF2J+pmtWEoRTHiAisIGobFxJ9u4r9XFEug9JnOn0zucPLIb/ez93Jm4JUXr8pj+XAswWZpzLXg==`
- `conpty.dll` SHA256: `E971856F89748DC3B458125E9AFDD79B5E9574A7C937676116D3CBBD3B71F492`
- `OpenConsole.exe` SHA256: `B17E48B07EF153B420F0A6E178BACD31FB4C3390E21AE746586213FC0719A775`
- Both files carry a valid Authenticode signature from Microsoft Corporation.

WTerm loads `conpty.dll` from its own folder (it starts `OpenConsole.exe`
from the same folder). If the files are missing, fail to load, or
`"conpty": "system"` is set in the settings, WTerm uses the ConPTY built into
Windows instead.

## License

MIT License

Copyright (c) Microsoft Corporation. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
