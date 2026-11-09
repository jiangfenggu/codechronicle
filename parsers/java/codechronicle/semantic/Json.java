package codechronicle.semantic;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 固定助手使用的小型 JSON 编解码器。它只处理数据，不加载脚本、反射类型或第三方插件。
 * Node 侧仍会重新校验业务结构；这里拒绝重复键和过深结构，避免协议含糊或递归耗尽。
 */
final class Json {
    private final String input;
    private int offset;

    private Json(String input) { this.input = input; }

    /** 解析一个完整 JSON 值，任何尾随正文都视为协议错误。 */
    static Object parse(String input) {
        Json parser = new Json(input);
        Object value = parser.value(0);
        parser.space();
        if (parser.offset != input.length()) throw new IllegalArgumentException("trailing-json");
        return value;
    }

    private void space() {
        while (offset < input.length() && " \r\n\t".indexOf(input.charAt(offset)) >= 0) offset++;
    }

    private char take() {
        if (offset >= input.length()) throw new IllegalArgumentException("truncated-json");
        return input.charAt(offset++);
    }

    private void expect(char c) {
        space();
        if (take() != c) throw new IllegalArgumentException("invalid-json");
    }

    /** 按 JSON 文法递归下降；数值在业务层另外限制为允许范围。 */
    private Object value(int depth) {
        if (depth > 64) throw new IllegalArgumentException("json-depth");
        space();
        if (offset >= input.length()) throw new IllegalArgumentException("empty-json");
        char c = input.charAt(offset);
        if (c == '"') return string();
        if (c == '{') {
            offset++;
            Map<String, Object> result = new LinkedHashMap<>();
            space();
            if (offset < input.length() && input.charAt(offset) == '}') { offset++; return result; }
            while (true) {
                space();
                String key = string();
                expect(':');
                if (result.containsKey(key)) throw new IllegalArgumentException("duplicate-key");
                result.put(key, value(depth + 1));
                space();
                char next = take();
                if (next == '}') return result;
                if (next != ',') throw new IllegalArgumentException("object-separator");
            }
        }
        if (c == '[') {
            offset++;
            List<Object> result = new ArrayList<>();
            space();
            if (offset < input.length() && input.charAt(offset) == ']') { offset++; return result; }
            while (true) {
                result.add(value(depth + 1));
                space();
                char next = take();
                if (next == ']') return result;
                if (next != ',') throw new IllegalArgumentException("array-separator");
            }
        }
        for (String literal : List.of("true", "false", "null")) {
            if (input.startsWith(literal, offset)) {
                offset += literal.length();
                return literal.equals("null") ? null : literal.equals("true");
            }
        }
        int start = offset;
        while (offset < input.length() && "-+0123456789.eE".indexOf(input.charAt(offset)) >= 0) offset++;
        String number = input.substring(start, offset);
        if (!number.matches("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?")) {
            throw new IllegalArgumentException("number");
        }
        double parsed = Double.parseDouble(number);
        if (!Double.isFinite(parsed)) throw new IllegalArgumentException("number-range");
        return parsed;
    }

    /** 处理标准转义；不能把反斜杠或引号当成可执行代码。 */
    private String string() {
        if (take() != '"') throw new IllegalArgumentException("string");
        StringBuilder result = new StringBuilder();
        while (true) {
            char c = take();
            if (c == '"') return result.toString();
            if (c < 32) throw new IllegalArgumentException("string-control");
            if (c != '\\') { result.append(c); continue; }
            char escaped = take();
            switch (escaped) {
                case '"', '\\', '/' -> result.append(escaped);
                case 'b' -> result.append('\b');
                case 'f' -> result.append('\f');
                case 'n' -> result.append('\n');
                case 'r' -> result.append('\r');
                case 't' -> result.append('\t');
                case 'u' -> {
                    if (offset + 4 > input.length()) throw new IllegalArgumentException("unicode");
                    String digits = input.substring(offset, offset + 4);
                    if (!digits.matches("[a-fA-F0-9]{4}")) throw new IllegalArgumentException("unicode");
                    result.append((char) Integer.parseInt(digits, 16)); offset += 4;
                }
                default -> throw new IllegalArgumentException("escape");
            }
        }
    }

    /** 编码仅支持本助手创建的值类型，不调用任意对象的自定义序列化逻辑。 */
    static String stringify(Object value) {
        if (value == null) return "null";
        if (value instanceof Boolean || value instanceof Number) return value.toString();
        if (value instanceof String text) {
            StringBuilder out = new StringBuilder("\"");
            for (int i = 0; i < text.length(); i++) {
                char c = text.charAt(i);
                switch (c) {
                    case '"' -> out.append("\\\"");
                    case '\\' -> out.append("\\\\");
                    case '\n' -> out.append("\\n");
                    case '\r' -> out.append("\\r");
                    case '\t' -> out.append("\\t");
                    default -> { if (c < 32) out.append(String.format("\\u%04x", (int) c)); else out.append(c); }
                }
            }
            return out.append('"').toString();
        }
        if (value instanceof List<?> list) return "[" + String.join(",", list.stream().map(Json::stringify).toList()) + "]";
        if (value instanceof Map<?, ?> map) return "{" + String.join(",", map.entrySet().stream()
                .map(entry -> stringify(entry.getKey()) + ":" + stringify(entry.getValue())).toList()) + "}";
        throw new IllegalArgumentException("unsupported-json-value");
    }

    /** 检查对象类型；unchecked 转型只在确认所有键为字符串之后发生。 */
    @SuppressWarnings("unchecked")
    static Map<String, Object> object(Object raw) {
        if (!(raw instanceof Map<?, ?> map) || map.keySet().stream().anyMatch(key -> !(key instanceof String))) {
            throw new IllegalArgumentException("object");
        }
        return (Map<String, Object>) map;
    }

    static String text(Object value) {
        if (!(value instanceof String text)) throw new IllegalArgumentException("text");
        return text;
    }

    static int integer(Object value, int min, int max) {
        if (!(value instanceof Number number)) throw new IllegalArgumentException("integer");
        double n = number.doubleValue();
        if (!Double.isFinite(n) || n != Math.floor(n) || n < min || n > max) throw new IllegalArgumentException("integer-range");
        return (int) n;
    }
}
