PORT ?=
NODE ?= node
PORT_ARG = $(if $(PORT),--port $(PORT))

.PHONY: serve dev stop test screenshot agent agent-uninstall agent-print log

serve:
	$(NODE) bin/paddock.mjs serve $(PORT_ARG)

dev:
	$(NODE) --watch bin/paddock.mjs serve $(PORT_ARG)

# 残っている Paddock を止める（launchd に登録しているときは agent-uninstall で止める。こちらで止めても立ち上げ直される）
stop:
	-pkill -f "[b]in/paddock.mjs serve"

test:
	$(NODE) --test "test/*.test.mjs"

screenshot:
	$(NODE) scripts/screenshot.mjs

agent:
	$(NODE) scripts/launchd.mjs install $(PORT_ARG)

agent-uninstall:
	$(NODE) scripts/launchd.mjs uninstall

agent-print:
	$(NODE) scripts/launchd.mjs print $(PORT_ARG)

log:
	tail -f $(HOME)/Library/Logs/paddock-server.log
