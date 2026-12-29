# Remora. Run `make` to list every target.

YARN ?= corepack yarn
TS   := node --experimental-strip-types --disable-warning=ExperimentalWarning

# Without a Chrome of its own, a computer often still has the one Playwright downloaded.
ifeq ($(REMORA_CHROME)$(shell command -v google-chrome google-chrome-stable chromium chromium-browser 2>/dev/null),)
PLAYWRIGHT_CHROME := $(lastword $(sort $(wildcard $(HOME)/.cache/ms-playwright/chromium-*/chrome-linux*/chrome)))
ifneq ($(PLAYWRIGHT_CHROME),)
export REMORA_CHROME := $(PLAYWRIGHT_CHROME)
endif
endif

.DEFAULT_GOAL := help
.PHONY: $(shell sed -n 's/^\([a-z0-9-]*\):.*/\1/p' $(firstword $(MAKEFILE_LIST)))

help: ## Show this help
	@awk 'BEGIN { FS = ":.*## " } \
		/^## -+ .* -+$$/ { gsub(/^## -+ | -+$$/, ""); printf "\n\033[1m%s\033[0m\n", $$0; next } \
		/^[a-z0-9-]+:.*## / { printf "  \033[36m%-15s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

## ---- Try it ----

setup: ## First time: install packages
	$(YARN) install

dev: ## A terminal where `remora` is this code, with a practice vault
	@$(TS) scripts/dev.ts

dev-reset: ## Forget everything in the practice vault
	@$(TS) scripts/dev.ts reset

## ---- Checks ----

check: check-types format-check test ## Everything to run before a commit

test: ## All the tests, or some (ARGS=test/vault.test.ts)
	$(TS) --test --test-reporter=spec --test-timeout=300000 $(if $(ARGS),$(ARGS),"test/*.test.ts")

check-types: ## Type-check
	$(YARN) check-types

format: ## Format every file
	$(YARN) format

format-check: ## Fail if a file is not formatted
	$(YARN) format:check

check-services: ## Ask every service in the list with a made-up key. Needs the internet
	$(YARN) check-services

## ---- Build ----

build: ## Build the command into dist/
	$(YARN) build

pack: ## Build the package, install it in an empty folder, and run it there
	@$(TS) scripts/pack.ts

logo: ## Draw the logo again into brand/
	$(TS) scripts/draw-logo.ts

## ---- Release (yours to run: these publish) ----

release: ## Check, tag and push a version (VERSION=0.2.0). GitHub then makes the release
	@$(TS) scripts/release.ts "$(VERSION)"

publish: ## Put the released version on npm. After `make release`, once GitHub has finished
	@$(TS) scripts/publish.ts
