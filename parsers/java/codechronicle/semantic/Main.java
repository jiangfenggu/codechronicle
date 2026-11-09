package codechronicle.semantic;

import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 固定解析助手入口：stdin/stdout 只传一次长度帧，不提供项目代码执行、插件或任意参数入口。
 * 业务异常仅输出固定类别，不把诊断中的源码、绝对路径或环境变量值交回日志。
 */
public final class Main {
    private Main() { }

    /**
     * 接收 Node 的固定协议并返回实际 JDK 身份和来源图。
     * @param args 必须为空；语言选项只能来自经过校验的数据帧
     * @throws Exception 帧格式或输出通道损坏时退出，由 Node 记录工具失败
     */
    public static void main(String[] args) throws Exception {
        if (args.length != 0) throw new IllegalArgumentException("arguments-not-supported");
        byte[] header = System.in.readNBytes(9);
        String prefix = new String(header, StandardCharsets.US_ASCII);
        if (!prefix.matches("[a-f0-9]{8}\n")) throw new IllegalArgumentException("frame-header");
        long count = Long.parseLong(prefix.substring(0, 8), 16);
        if (count < 2 || count > 128000000) throw new IllegalArgumentException("input-limit");
        byte[] bytes = System.in.readNBytes((int) count);
        if (bytes.length != count || System.in.read() != -1) throw new IllegalArgumentException("frame-length");
        String json = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString();
        Map<String, Object> input = Json.object(Json.parse(json));
        if (Json.integer(input.get("version"), 1, 1) != 1) throw new IllegalArgumentException("version");
        Map<String, Object> output = new LinkedHashMap<>();
        output.put("version", 1);
        output.put("requestId", Json.text(input.get("requestId")));
        output.put("providerId", "java-jdk-semantic");
        output.put("providerVersion", "java-jdk-semantic-v1");
        output.put("runtimeVersion", Runtime.version().toString());
        try {
            String action = Json.text(input.get("action"));
            if (action.equals("analyze")) output.put("result", Analyzer.analyze(input));
            else if (action.equals("contracts-v1")) output.put("result", ContractAnalyzer.analyze(input));
            else if (action.equals("messages-v1")) output.put("result", ContractAnalyzer.analyzeMessages(input));
            else if (action.equals("probe")) output.put("result", Map.of("compiler", javax.tools.ToolProvider.getSystemJavaCompiler() != null));
            else throw new IllegalArgumentException("action");
            output.put("error", null);
        } catch (Exception | LinkageError error) {
            output.put("result", null);
            output.put("error", "java-analysis-failed");
        }
        byte[] body = Json.stringify(output).getBytes(StandardCharsets.UTF_8);
        if (body.length > 128000000) throw new IllegalArgumentException("output-limit");
        System.out.write((String.format("%08x", body.length) + "\n").getBytes(StandardCharsets.US_ASCII));
        System.out.write(body);
        System.out.flush();
    }
}
