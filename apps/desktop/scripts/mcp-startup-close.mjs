// Audited cleanup transform of a build copy, never the installed dependency.
import { createHash } from 'node:crypto';
export const MCP_CLIENT_PATH = 'dist/mcp-client.js';
export const MCP_CLIENT_VERSION = '0.34.36';
export const MCP_CLIENT_UPSTREAM_SHA256 = 'a66d19b16c4ac48e5df90b15c6f5384d492297583110ee8334d85d97951ea2f5';
/** How long a closed stdio child is waited for after the last kill, before close() returns anyway. */
export const MCP_CLOSE_FINAL_WAIT_MS = 2000;

export function transformMcpStartupClose(source, version) {
  const bytes = Buffer.isBuffer(source) ? source : Buffer.from(source);
  if (version !== MCP_CLIENT_VERSION || createHash('sha256').update(bytes).digest('hex') !== MCP_CLIENT_UPSTREAM_SHA256) {
    throw new Error('Unsupported MCP client: refusing unvalidated cleanup transform');
  }
  let text = bytes.toString('utf8');
  const replace = (from, to) => {
    if (text.split(from).length !== 2) throw new Error('MCP startup cleanup contract mismatch');
    text = text.replace(from, () => to);
  };
  const startup = `        this._pendingListChangedConfig = undefined;
      }
    } catch (error2) {
      this.close();
      throw error2;
    }`;
  // Otherwise the outer catch's second close sees an already-cleared _process
  // and resolves while the first (unawaited) close still owns a live child.
  replace(startup, startup.replace('      this.close();', '      await this.close();'));
  const terminal = `          processToClose.kill("SIGKILL");
        } catch {}
      }
    }
    this._readBuffer.clear();`;
  // Sending a kill is not proof of exit, so the child's close is waited for.
  // But only for a bounded time: a grandchild that outlived the child (a
  // cmd.exe wrapper's server on Windows) keeps the pipe open, close is then
  // never emitted, and an unbounded wait here blocked every later quit and
  // update for the rest of the session.
  replace(terminal, terminal.replace('      }\n    }', `      }\n      await Promise.race([closePromise, new Promise((resolve) => setTimeout(resolve, ${MCP_CLOSE_FINAL_WAIT_MS}).unref())]);\n    }`));
  const terminate = `          processToClose.kill("SIGTERM");
        } catch {}
        await Promise.race([closePromise, new Promise((resolve) => setTimeout(resolve, 2000).unref())]);`;
  // On Windows kill() ends only the direct child. A command connector started
  // through a .cmd shim is cmd.exe with the real server beneath it; ending
  // cmd.exe alone orphans the server, which can no longer be found by its
  // parent. So the whole tree is ended first, while it can still be walked.
  // If taskkill can't be run or refuses, the child is ended as before.
  replace(terminate, terminate.replace('          processToClose.kill("SIGTERM");', `          if (process3.platform === "win32" && processToClose.pid) {
            const fallback = () => {
              try {
                if (processToClose.exitCode === null) processToClose.kill("SIGTERM");
              } catch {}
            };
            const treeKill = import_cross_spawn.default("taskkill", ["/PID", String(processToClose.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
            treeKill.on("error", fallback);
            treeKill.on("exit", (code) => {
              if (code !== 0) fallback();
            });
            treeKill.unref();
          } else {
            processToClose.kill("SIGTERM");
          }`));
  return text;
}
