/** 自包含的合成消息测试材料；真实固定JDK parse，测试不依赖开发机器的.local录制目录。 */
import { buildJavaHelper } from "./semantic-tools";
import { parseSemanticConfig } from "./semantic-config";
import { executeJavaSemantic } from "./semantic-process";
import { hash } from "./paths";
import type { SourceFile } from "./types";
import type { SemanticToolIdentity } from "./semantic-types";

export interface MessageTestFixture { raw: Record<string, unknown>; files: SourceFile[]; tool: SemanticToolIdentity; maxNodes: number; maxDepth: number }
const fixtures = new Map<string, MessageTestFixture>();
let initialized: Promise<void> | undefined;

/** before钩子显式初始化，模块导入自身不启动工具。所有函数体只作为文本被解析。 */
export function initializeMessageTestFixtures(): Promise<void> {
    return initialized ??= (async () => {
        const helper = await buildJavaHelper(), config = parseSemanticConfig({ enabled: true, java: { helperDirectory: helper.directory } })!;
        const sample = 'package sample; import org.springframework.kafka.core.KafkaTemplate; import org.springframework.kafka.annotation.KafkaListener; class Example { KafkaTemplate<String,String> sender; static final String TOPIC="order."+"created"; void produce(){ sender.send(TOPIC,"中文🙂"); } @KafkaListener(topics=TOPIC,groupId="stock") void consume(String payload){} }';
        const producer = 'package orders; import org.springframework.kafka.core.KafkaTemplate; class Publisher { KafkaTemplate<String,String> sender; Publisher(KafkaTemplate<String,String> sender){this.sender=sender;} static final String TOPIC="order."+"created"; void publish(){sender.send(TOPIC,"payload");} }';
        const consumer = 'package stock; import org.springframework.kafka.annotation.KafkaListener; class Listener { @KafkaListener(topics="order.created",groupId="stock") void receive(String payload){} }';
        const cases: [string, string[], string, number][] = [
            ["messages", [sample], "root", 2000], ["producer", [producer], "root/orders", 2000], ["consumer", [consumer], "root/stock", 2000],
            ["consumers", [consumer.replace('groupId="stock"', 'groupId="stock-a"').replace('void receive(String payload){}', 'void receive(String payload){} @KafkaListener(topics="order.created",groupId="stock-b") void audit(String payload){}')], "root/stock", 2000],
            ["shadow-topic", [producer.replace('void publish(){', 'void publish(String TOPIC){')], "root/orders", 2000],
            ["field-topic", [producer.replace('class Publisher {', 'class Topics { public static final String VALUE="order.created"; } class Publisher { Other Topics;').replace('sender.send(TOPIC,', 'sender.send(Topics.VALUE,')], "root/orders", 2000],
            ["spoof-template", [producer.replace('import org.springframework.kafka.core.KafkaTemplate;', '').replace('class Publisher', 'class KafkaTemplate<K,V>{} class Publisher')], "root/orders", 2000],
            ["spoof-listener", [consumer.replace('import org.springframework.kafka.annotation.KafkaListener;', '@interface KafkaListener { String topics(); String groupId(); }')], "root/stock", 2000],
            ["duplicate-listener", [consumer.replace('@KafkaListener(topics="order.created",groupId="stock")', '@KafkaListener(topics="order.created",groupId="stock") @KafkaListener(topics="order.created",groupId="other")')], "root/stock", 2000],
            ["unsupported-context", ['class A { Sender sender; Object field = sender.send("field",1); { sender.send("init",1); } A(){sender.send("ctor",1);} }'], "root", 2000],
            ["parse-error", ['class Broken { void broken( }'], "root", 2000],
            ["shared-budget", ['class Large { Sender sender; void run(){' + 'int x=0;'.repeat(1600) + 'sender.send("topic",x); }}', sample], "root", 100],
        ];
        for (const [name, texts, prefix, maxNodes] of cases) {
            const files: SourceFile[] = texts.map((text, i) => ({ id: `${prefix}/Source${i}.java`, repo: "root", path: `${prefix.slice(5) ? prefix.slice(5) + "/" : ""}Source${i}.java`, text, hash: hash(text), bytes: Buffer.byteLength(text), truncated: false, language: "java", kind: "code", symbols: [], imports: [] }));
            const response = await executeJavaSemantic(config, { action: "messages-v1", languageLevel: "17", maxNodes, maxDepth: 64, files: files.map(file => ({ id: file.id, text: file.text })) });
            fixtures.set(name, { raw: response.result as Record<string, unknown>, files, tool: response.tool, maxNodes, maxDepth: 64 });
        }
    })();
}

/** 每个测试得到独立深拷贝，反例修改不污染其他测试。 */
export function messageTestFixture(name = "messages"): MessageTestFixture {
    const value = fixtures.get(name); if (!value) throw new Error("message-test-fixture-not-initialized"); return structuredClone(value);
}
