# StartOS s9pk packaging Makefile
# Requires: docker buildx, start-sdk (https://github.com/Start9Labs/start-os)
PKG_ID := mostrifier
PKG_VERSION := 1.2.0
TS_FILES := $(shell find ./scripts -name '*.ts')

.DELETE_ON_ERROR:

all: verify

verify: $(PKG_ID).s9pk
	start-sdk verify s9pk $(PKG_ID).s9pk

clean:
	rm -rf docker-images $(PKG_ID).s9pk scripts/embassy.js

docker-images/aarch64.tar: Dockerfile.start9 docker_entrypoint.sh check-web.sh
	mkdir -p docker-images
	docker buildx build --tag start9/$(PKG_ID)/main:$(PKG_VERSION) \
		--platform=linux/arm64 \
		--file Dockerfile.start9 \
		--output type=docker,dest=docker-images/aarch64.tar ../..

docker-images/x86_64.tar: Dockerfile.start9 docker_entrypoint.sh check-web.sh
	mkdir -p docker-images
	docker buildx build --tag start9/$(PKG_ID)/main:$(PKG_VERSION) \
		--platform=linux/amd64 \
		--file Dockerfile.start9 \
		--output type=docker,dest=docker-images/x86_64.tar ../..

scripts/embassy.js: $(TS_FILES)
	deno bundle scripts/embassy.ts scripts/embassy.js

$(PKG_ID).s9pk: manifest.yaml instructions.md scripts/embassy.js docker-images/aarch64.tar docker-images/x86_64.tar
	start-sdk pack
