ACCEPTED_WARNINGS = deno-command

include puddle.mk

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read --allow-write --allow-run=ffmpeg --allow-env=HOME extensions/models/
