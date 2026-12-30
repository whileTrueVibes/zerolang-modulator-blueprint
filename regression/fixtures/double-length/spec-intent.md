Return twice the input byte length as ASCII decimal followed by LF, exit 0.
The leaf receives the byte count in RSI and returns twice that count in RAX.
Count bytes, not Unicode characters. Empty input returns 0. The fixture covers
empty input, two ASCII bytes, and the three UTF-8 bytes encoding ก.
Non-goals: Unicode decoding and inputs whose doubled length overflows uint64.
