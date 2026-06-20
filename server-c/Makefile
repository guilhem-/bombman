# NOTES: This server has zero external deps — SHA-1 is inlined (RFC 3174).
# If you'd rather link OpenSSL: `sudo apt-get install libssl-dev` and rebuild
# with `make CFLAGS="-O2 -Wall -Wextra -std=c11 -DHAVE_OPENSSL" LDLIBS=-lcrypto`.
CC      ?= gcc
CFLAGS  ?= -O2 -Wall -Wextra -std=c11 -pthread
LDLIBS  ?=
SRC     := $(wildcard src/*.c)
OUT     := build/bombman-server

# Test binary: builds game + bot + modes (game.c depends on it) + the test
# harness; deliberately drops main.c and the network/ws/proto sources so
# the test stands alone.
TEST_SRC := src/game.c src/bot.c src/modes.c tests/test_bot.c
TEST_OUT := build/test_bot

.PHONY: all clean tests

all: $(OUT)

$(OUT): $(SRC)
	@mkdir -p build
	$(CC) $(CFLAGS) -o $(OUT) $(SRC) $(LDLIBS)

tests: $(TEST_OUT)
	$(TEST_OUT)

$(TEST_OUT): $(TEST_SRC)
	@mkdir -p build
	$(CC) $(CFLAGS) -Isrc -o $(TEST_OUT) $(TEST_SRC)

clean:
	rm -rf build
